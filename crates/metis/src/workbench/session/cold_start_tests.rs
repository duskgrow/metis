use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant, UNIX_EPOCH},
};

use gpui_kit::{
    AppContext as _, Bounds, Entity, Focusable, Point, TestAppContext, VisualTestContext,
    WindowBounds, WindowHandle, WindowOptions,
    base::{Root, test_support},
    px, size,
    test::TestWindowExt as _,
};
use metis::{
    client::{
        ApprovalOutcome, ApprovalRequest, DshClient, DshClientConfig, ModelDiscoveryRequest,
        ModelRoute, ModelSelection, SettingsPathOp,
    },
    headless::HostMode,
    runtime::DshRuntimeConfig,
    session_transport::{LocalHostRegistry, LocalSessionConfig, TransportCommand, TransportEvent},
};
use serde_json::json;
use tokio::sync::mpsc;

use super::{
    ConnectionState, ExecutionState, HostAccessState, SessionKey, TimelineItem, Workbench,
    WorkbenchProjection,
    host_bridge::{HistoryPaginationView, HostSessionBridge},
    local_host::{COLD_START_RESULTS, SessionRecoveryState},
};

const WAIT: Duration = Duration::from_secs(30);

struct TestDirectory {
    path: PathBuf,
}

impl TestDirectory {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "metis-workbench-cold-start-{name}-{}",
            std::process::id()
        ));
        if path.exists() {
            fs::remove_dir_all(&path).expect("remove stale Workbench test directory");
        }
        fs::create_dir_all(&path).expect("create Workbench test directory");
        Self { path }
    }
}

impl Drop for TestDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn metis_binary() -> PathBuf {
    let test_binary = std::env::current_exe().expect("locate cold-start test binary");
    let name = if cfg!(windows) { "metis.exe" } else { "metis" };
    for ancestor in test_binary.ancestors().take(10) {
        let candidate = ancestor.join(name);
        if candidate != test_binary && candidate.is_file() {
            return candidate;
        }
    }
    panic!("no normal Metis binary beside {test_binary:?}");
}

fn cold_start_config(directory: &TestDirectory) -> LocalSessionConfig {
    let layout = crate::HostLayout::locate_from(metis_binary()).expect("locate source Host layout");
    LocalSessionConfig::local_path(
        DshRuntimeConfig {
            metis_executable: layout.executable,
            node_executable: layout.node_executable,
            host_entrypoint: layout.host_entrypoint,
            home: directory.path.join("state").join("host"),
            startup_timeout: WAIT,
            shutdown_timeout: Duration::from_secs(15),
        },
        &directory.path,
        DshClientConfig::default(),
        UNIX_EPOCH,
    )
    .expect("UTF-8 test directory path")
}

fn model_fixture_config(directory: &TestDirectory) -> LocalSessionConfig {
    model_fixture_config_with_default(directory, "metis-model-reasoning", "metis-shared")
}

fn model_fixture_config_with_default(
    directory: &TestDirectory,
    default_provider: &str,
    default_model: &str,
) -> LocalSessionConfig {
    model_fixture_config_with_plugins(directory, default_provider, default_model, &[])
}

fn model_fixture_config_with_plugins(
    directory: &TestDirectory,
    default_provider: &str,
    default_model: &str,
    extra_plugins: &[(&str, PathBuf)],
) -> LocalSessionConfig {
    let mut config = cold_start_config(directory);
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/metis-host/test/model-fixture.js");
    let mut inserted = vec![json!({ "id": "metis-test-model", "name": fixture })];
    for (id, path) in extra_plugins {
        inserted.push(json!({ "id": id, "name": path }));
    }
    let patch = json!([
        { "id": "llm-deepseek", "disabled": true },
        { "id": "llm-deepseek-account", "disabled": true },
        { "id": "llm-pi-ai", "disabled": true },
        { "id": "session-title-llm", "disabled": true },
        { "id": "agent-default-model", "config": {
            "provider": default_provider, "model": default_model
        } },
        { "insert": inserted }
    ]);
    // Install the fixture in the stable home before importing the normal Host entry point.
    let wrapper = directory.path.join("start-model-host.mjs");
    fs::write(
        &wrapper,
        format!(
            r"import {{ writeFile }} from 'node:fs/promises';
import {{ join }} from 'node:path';
import {{ pathToFileURL }} from 'node:url';
await writeFile(join(process.env.DSH_HOME, 'cordis.patch.yml'), JSON.stringify({patch}));
await import(pathToFileURL({entrypoint}));
",
            entrypoint = json!(
                config
                    .local_runtime()
                    .expect("local runtime")
                    .host_entrypoint
            ),
        ),
    )
    .expect("write model fixture Host wrapper");
    config
        .local_runtime_mut()
        .expect("local runtime")
        .host_entrypoint = wrapper;
    config
}

fn run_artifacts(home: &Path) -> std::io::Result<Vec<PathBuf>> {
    let entries = match fs::read_dir(home) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    Ok(entries
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            name.starts_with("run-") || name.starts_with(".run-")
        })
        .map(|entry| entry.path())
        .collect())
}

fn open_cold_start(
    cx: &mut TestAppContext,
    config: LocalSessionConfig,
) -> (WindowHandle<Root>, Entity<Workbench>) {
    cx.update(gpui_kit::init);
    cx.update(|cx| {
        let (window, view) = gpui_kit::open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds {
                    origin: Point::default(),
                    size: size(px(1100.), px(720.)),
                })),
                ..Default::default()
            },
            cx,
            |window, cx| {
                let view = cx.new(|cx| Workbench::cold_start(config, window, cx));
                view.update(cx, |this, cx| this.mount(window, cx));
                view
            },
        )
        .expect("open cold-start Workbench");
        (window.downcast::<Root>().expect("Base Root"), view)
    })
}

fn open_cold_start_shared(
    cx: &mut TestAppContext,
    config: LocalSessionConfig,
    registry: &LocalHostRegistry,
) -> (WindowHandle<Root>, Entity<Workbench>) {
    let registry = registry.clone();
    cx.update(gpui_kit::init);
    cx.update(|cx| {
        let (window, view) = gpui_kit::open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds {
                    origin: Point::default(),
                    size: size(px(1100.), px(720.)),
                })),
                ..Default::default()
            },
            cx,
            |window, cx| {
                let view = cx.new(|cx| Workbench::cold_start_shared(config, &registry, window, cx));
                view.update(cx, |this, cx| this.mount(window, cx));
                view
            },
        )
        .expect("open cold-start Workbench");
        (window.downcast::<Root>().expect("Base Root"), view)
    })
}

fn visual(handle: WindowHandle<Root>, cx: &TestAppContext) -> VisualTestContext {
    VisualTestContext::from_window(handle.into(), cx)
}

fn wait_for(
    cx: &mut VisualTestContext,
    what: &str,
    mut predicate: impl FnMut(&mut VisualTestContext) -> bool,
) {
    let deadline = Instant::now() + WAIT;
    loop {
        cx.executor().advance_clock(Duration::from_millis(10));
        cx.run_until_parked();
        if predicate(cx) {
            return;
        }
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn render(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
    });
    cx.run_until_parked();
}

fn assert_host_access(
    view: &Entity<Workbench>,
    cx: &mut VisualTestContext,
    access: HostAccessState,
    expected_copy: &str,
) {
    view.read_with(cx, |view, _| assert_eq!(view.host_access, Some(access)));
    cx.update(|window, _| {
        assert!(window.find("session-connection").visible());
        let painted = test_support::texts(window);
        assert!(
            painted.iter().any(|text| text.text() == expected_copy),
            "missing painted Host access {expected_copy:?}: {painted:?}"
        );
    });
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(unix)]
fn process_running(pid: u32) -> bool {
    let pid = i32::try_from(pid).expect("Host PID fits in i32");
    !matches!(
        nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None),
        Err(nix::errno::Errno::ESRCH)
    )
}

#[cfg(windows)]
fn process_running(pid: u32) -> bool {
    use std::os::windows::process::CommandExt as _;

    let output = Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .expect("query Windows process table with tasklist");
    output.status.success()
        && String::from_utf8_lossy(&output.stdout).contains(&format!(",\"{pid}\","))
}

#[cfg(unix)]
fn force_kill_process(pid: u32) {
    let pid = i32::try_from(pid).expect("Host PID fits in i32");
    let _ = nix::sys::signal::kill(
        nix::unistd::Pid::from_raw(pid),
        nix::sys::signal::Signal::SIGKILL,
    );
}

#[cfg(windows)]
fn force_kill_process(pid: u32) {
    use std::os::windows::process::CommandExt as _;

    let _ = Command::new("taskkill")
        .args(["/F", "/T", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Keep the real-Host lifecycle assertions in order.
fn real_host_cold_start_projects_notices_and_cleans_up_on_window_close(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("success");
    let config = cold_start_config(&directory);
    let home = config.local_runtime().expect("local runtime").home.clone();
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    // Assert the initial frame before yielding to Host startup.
    cx.update(|window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
    });
    assert_host_access(
        &view,
        &mut cx,
        HostAccessState::Starting,
        "Starting · Discovering or starting the Host",
    );
    wait_for(&mut cx, "the real Host snapshot", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().is_some_and(|session| {
                session.connection == ConnectionState::Online && session.generation == 1
            })
        })
    });

    let (key, watchdog, host_process) = view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().expect("active local Host");
        let runtime = host.local.runtime();
        (
            view.current_projection()
                .expect("current Session")
                .key
                .clone(),
            runtime.id(),
            runtime.host_process_id().expect("running Node Host PID"),
        )
    });
    let transport_thread = cx.update(|_, cx| {
        view.update(cx, |view, _| {
            view.host
                .as_ref()
                .expect("active local Host")
                .sessions
                .borrow_mut()
                .get_mut(&key)
                .expect("active Session")
                .transport
                .thread()
                .expect("transport thread")
        })
    });
    cx.update(|_, cx| {
        view.update(cx, |view, _| {
            view.host
                .as_ref()
                .expect("active local Host")
                .sessions
                .borrow()
                .get(&key)
                .expect("active Session")
                .transport
                .commands()
                .try_send(metis::session_transport::TransportCommand::Answer {
                    request: ApprovalRequest {
                        client_id: "foreign-generation".to_owned(),
                        event_id: "foreign-event".to_owned(),
                        agent_id: key.session_id,
                        request: json!({"callId": "call-1", "toolName": "bash"}),
                    },
                    outcome: ApprovalOutcome::Rejected,
                })
                .expect("record forged approval");
        });
    });
    wait_for(&mut cx, "the rendered command failure", |cx| {
        view.read_with(cx, |view, cx| {
            view.composer.as_ref().is_some_and(|composer| {
                composer
                    .read(cx)
                    .feedback()
                    .is_some_and(|feedback| feedback.contains("$events/result"))
            })
        })
    });
    render(&mut cx);
    cx.update(|window, _| {
        assert!(test_support::texts(window).iter().any(|text| {
            text.text()
                .contains("$events/result was not completed by the Host")
        }));
    });

    let connection = home.join(metis::headless::CONNECTION_FILE_NAME);
    let durable = home.join("host-profile").join("package.json");
    assert!(home.is_dir());
    assert!(durable.is_file());
    assert!(connection.is_file());
    assert_eq!(
        run_artifacts(&home).expect("read stable artifacts"),
        [] as [PathBuf; 0]
    );
    cx.update(|window, cx| {
        window.remove_window();
        cx.shutdown();
    });
    drop(view);
    let deadline = Instant::now() + WAIT;
    while !transport_thread.is_finished()
        || connection.exists()
        || process_running(watchdog)
        || process_running(host_process)
    {
        assert!(
            Instant::now() < deadline,
            "timed out closing the real Workbench Host: transport_finished={} connection_exists={} watchdog_running={} host_running={}",
            transport_thread.is_finished(),
            connection.exists(),
            process_running(watchdog),
            process_running(host_process),
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    transport_thread.join().expect("join transport thread");
    assert!(home.is_dir());
    assert!(durable.is_file());
    assert!(!connection.exists());
    assert_eq!(
        run_artifacts(&home).expect("read retained artifacts"),
        [] as [PathBuf; 0]
    );
}

fn open_project_path(cx: &mut VisualTestContext, view: &Entity<Workbench>, path: &Path) {
    let input = view.read_with(cx, |view, cx| {
        view.navigation.read(cx).project_path_input(cx)
    });
    let focus = input.read_with(cx, Focusable::focus_handle);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_value(path.to_str().expect("UTF-8 fixture path"), window, cx);
        });
        window.focus(&focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
    });
}

fn current_key(view: &Entity<Workbench>, cx: &VisualTestContext) -> SessionKey {
    view.read_with(cx, |view, _| {
        view.current_projection()
            .expect("current Session")
            .key
            .clone()
    })
}

fn select_project_session_with_keys(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    key: &SessionKey,
) {
    let (field, tree) = view.read_with(cx, |view, cx| {
        let navigation = view.navigation.read(cx);
        (navigation.project_path_focus(cx), navigation.tree_state(cx))
    });
    let id = super::session_id(key);
    cx.update(|window, cx| {
        window.focus(&field, cx);
        window.render_frame(cx);
        window.press("tab", cx);
        window.press("tab", cx);
        window.render_frame(cx);
        assert_eq!(window.find("session-navigation-tree").focused(), Some(true));
        for _ in 0..5 {
            if tree
                .read(cx)
                .selected_item()
                .is_some_and(|item| item.id.as_str() == id)
            {
                window.press("enter", cx);
                return;
            }
            window.press("down", cx);
            window.render_frame(cx);
        }
        panic!("could not reach the target Session from the project form");
    });
}

fn stage_project_fixture(path: &Path) {
    fs::create_dir(path).expect("create Git fixture directory");
    fs::write(path.join("second-project.txt"), "from the second project\n")
        .expect("write Git fixture");
    let git = |args: &[&str]| {
        let output = Command::new("git")
            .args(["--no-pager", "--no-optional-locks"])
            .args(args)
            .current_dir(path)
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .expect("run Git fixture command");
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "--quiet"]);
    git(&["add", "--", "second-project.txt"]);
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Assert project opening, review and teardown in one window.
fn real_host_opens_another_project_and_reviews_its_worktree_diff(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("project-open");
    let second_project = directory.path.join("第二个项目 with spaces");
    stage_project_fixture(&second_project);
    let config = cold_start_config(&directory);
    let home = config.local_runtime().expect("local runtime").home.clone();
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "the initial Host snapshot", |cx| {
        view.read_with(cx, |view, _| view.project_form_state().1)
    });
    let initial = current_key(&view, &cx);
    let (watchdog, host_process) = view.read_with(&cx, |view, _| {
        let runtime = view.host.as_ref().unwrap().local.runtime();
        (
            runtime.id(),
            runtime.host_process_id().expect("running Node Host"),
        )
    });
    let composer = view.read_with(&cx, |view, _| view.composer.clone().unwrap());
    let draft = composer.read_with(&cx, super::composer::Composer::input_state);
    cx.update(|window, cx| {
        draft.update(cx, |draft, cx| draft.set_value("保留这份草稿", window, cx));
    });

    open_project_path(&mut cx, &view, &second_project);
    wait_for(&mut cx, "the second project to become selected", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.project_title == "第二个项目 with spaces")
        })
    });
    let second = current_key(&view, &cx);
    assert_ne!(second.worktree.project, initial.worktree.project);
    view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().unwrap();
        assert_eq!(host.local.runtime().id(), watchdog);
        let sessions = host.sessions.borrow();
        assert_eq!(sessions.len(), 2);
        assert!(
            sessions
                .values()
                .all(|session| session.bridge.cursor().is_some())
        );
        assert_eq!(view.projection.sessions.len(), 2);
    });

    render(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    wait_for(&mut cx, "the Worktree diff response", |cx| {
        cx.update(|window, cx| {
            window.render_frame(cx);
            [
                "worktree-diff-content",
                "worktree-diff-error",
                "worktree-diff-empty",
                "worktree-diff-offline",
            ]
            .iter()
            .any(|id| window.try_find(*id).is_some())
        })
    });
    cx.update(|window, cx| {
        assert!(
            window.try_find("worktree-diff-content").is_some(),
            "Diff failed: {:?}",
            test_support::texts(window)
                .iter()
                .map(|text| text.text().to_string())
                .collect::<Vec<_>>()
        );
        let mut file = window.within(("diff-file", 0_usize));
        assert!(
            file.find("collapse-file")
                .label()
                .is_some_and(|label| label.contains("second-project.txt"))
        );
        assert_eq!(
            file.within(("new", 0_usize)).find("source").label(),
            Some("from the second project")
        );
        window.click("review-rail-close", cx);
    });
    assert_eq!(current_key(&view, &cx), second);

    select_project_session_with_keys(&mut cx, &view, &initial);
    render(&mut cx);
    assert_eq!(current_key(&view, &cx), initial);
    assert_eq!(
        composer.read_with(&cx, super::composer::Composer::input_state),
        draft
    );
    assert_eq!(
        draft.read_with(&cx, |draft, _| draft.value()),
        "保留这份草稿"
    );

    open_project_path(&mut cx, &view, &second_project.join("."));
    wait_for(&mut cx, "the existing project Session", |cx| {
        current_key(&view, cx) == second
    });
    let commands = view.read_with(&cx, |view, _| {
        let sessions = view.host.as_ref().unwrap().sessions.borrow();
        assert_eq!(
            sessions.len(),
            2,
            "reopening must not start another transport"
        );
        sessions
            .values()
            .map(|session| session.transport.commands())
            .collect::<Vec<_>>()
    });
    // The window owns the Host even when a caller still holds the view.
    cx.update(|window, _| window.remove_window());
    cx.run_until_parked();
    assert!(home.is_dir());
    assert!(!home.join(metis::headless::CONNECTION_FILE_NAME).exists());
    assert_eq!(
        run_artifacts(&home).expect("read Workbench home"),
        [] as [PathBuf; 0]
    );
    assert!(commands.iter().all(tokio::sync::mpsc::Sender::is_closed));
    assert!(!process_running(watchdog));
    assert!(!process_running(host_process));
    drop(view);
}

#[gpui_kit::test]
fn real_host_prompt_receipt_settles_only_its_background_session(cx: &mut TestAppContext) {
    const PROMPT: &str = "第一项目的提示词";
    const OTHER_DRAFT: &str = "第二项目的草稿";
    let directory = TestDirectory::new("project-receipt");
    let second_project = directory.path.join("second");
    fs::create_dir(&second_project).expect("create another project");
    let (handle, view) = open_cold_start(cx, model_fixture_config(&directory));
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "the first Session and its model catalog", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.models.len() == 2)
        })
    });
    let first = current_key(&view, &cx);
    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let first_input = composer.read_with(&cx, super::composer::Composer::input_state);

    open_project_path(&mut cx, &view, &second_project);
    wait_for(&mut cx, "the second Session", |cx| {
        current_key(&view, cx) != first
    });
    let second = current_key(&view, &cx);
    let second_input = composer.read_with(&cx, super::composer::Composer::input_state);
    cx.update(|window, cx| {
        second_input.update(cx, |input, cx| input.set_value(OTHER_DRAFT, window, cx));
        view.update(cx, |view, cx| view.open_session(first.clone(), window, cx));
        first_input.update(cx, |input, cx| input.set_value(PROMPT, window, cx));
    });
    render(&mut cx);

    cx.update(|window, cx| {
        window.click("composer-submit", cx);
        // Switch in the same UI update, before the event pump can deliver a receipt.
        assert_eq!(first_input.read(cx).value(), PROMPT);
        view.update(cx, |view, cx| view.open_session(second.clone(), window, cx));
    });
    wait_for(
        &mut cx,
        "the Host receipt and first Session's transcript",
        |cx| {
            first_input.read_with(cx, |input, _| input.value().is_empty())
                && view.read_with(cx, |view, _| {
                    view.projection.session(&first).is_some_and(|session| {
                        session.items.iter().any(|item| {
                        matches!(item, TimelineItem::User { text, .. } if text.as_ref() == PROMPT)
                    })
                    })
                })
        },
    );
    assert_eq!(current_key(&view, &cx), second);
    assert_eq!(
        second_input.read_with(&cx, |input, _| input.value()),
        OTHER_DRAFT
    );
    view.read_with(&cx, |view, _| {
        assert!(
            view.current_projection()
                .unwrap()
                .items
                .iter()
                .all(|item| !matches!(item, TimelineItem::User { .. }))
        );
    });
}

#[gpui_kit::test]
fn reopening_a_project_recovers_its_session_after_the_follow_ends(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("project-reopen");
    let (handle, view) = open_cold_start(cx, cold_start_config(&directory));
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "the first Session", |cx| {
        view.read_with(cx, |view, _| view.current_projection().is_some())
    });
    let (key, generation, watchdog, composer) = view.read_with(&cx, |view, _| {
        let session = view.current_projection().unwrap();
        (
            session.key.clone(),
            session.generation,
            view.host.as_ref().unwrap().local.runtime().id(),
            view.composer.clone().unwrap(),
        )
    });
    let draft = composer.read_with(&cx, super::composer::Composer::input_state);
    cx.update(|window, cx| {
        draft.update(cx, |draft, cx| draft.set_value("Unsent draft", window, cx));
        let host = view.read(cx).host.as_ref().unwrap();
        host.sessions.borrow()[&key].transport.request_close();
    });
    wait_for(&mut cx, "the ended follow to become Offline", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().unwrap().connection == ConnectionState::Offline
        })
    });
    assert!(view.read_with(&cx, |view, _| view.project_form_state().1));

    open_project_path(&mut cx, &view, &directory.path);
    wait_for(&mut cx, "a fresh follow generation", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().is_some_and(|session| {
                session.key == key
                    && session.connection == ConnectionState::Online
                    && session.generation > generation
            }) && !view.project_form_state().0
        })
    });
    assert_eq!(
        composer.read_with(&cx, super::composer::Composer::input_state),
        draft
    );
    assert_eq!(
        draft.read_with(&cx, |draft, _| draft.value()),
        "Unsent draft"
    );
    view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().unwrap();
        assert_eq!(host.local.runtime().id(), watchdog);
        assert_eq!(host.sessions.borrow().len(), 1);
    });
}

#[gpui_kit::test]
fn closed_transport_reconnects_automatically_and_preserves_the_draft(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("project-auto-reconnect");
    let (handle, view) = open_cold_start(cx, cold_start_config(&directory));
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "the first Session", |cx| {
        view.read_with(cx, |view, _| view.current_projection().is_some())
    });
    let (key, generation, watchdog, composer) = view.read_with(&cx, |view, _| {
        let session = view.current_projection().unwrap();
        (
            session.key.clone(),
            session.generation,
            view.host.as_ref().unwrap().local.runtime().id(),
            view.composer.clone().unwrap(),
        )
    });
    let draft = composer.read_with(&cx, super::composer::Composer::input_state);
    cx.update(|window, cx| {
        draft.update(cx, |draft, cx| {
            draft.set_value("Unsent across reconnect", window, cx);
        });
        let host = view.read(cx).host.as_ref().unwrap();
        host.sessions.borrow()[&key].transport.request_close();
    });
    wait_for(&mut cx, "the ended follow to become Offline", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().unwrap().connection == ConnectionState::Offline
        })
    });
    assert!(
        composer
            .read_with(&cx, |composer, _| composer.feedback())
            .is_some_and(|feedback| feedback.contains("Reconnecting automatically"))
    );
    let (url, session_id) = view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().unwrap();
        (
            host.local.runtime().auth_url().to_owned(),
            host.local.session_id().expect("initial session").to_owned(),
        )
    });
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(async {
            let client = DshClient::connect(&url, DshClientConfig::default())
                .await
                .expect("test observer");
            client
                .rename_session(&session_id, "Renamed while offline")
                .await
                .expect("rename while the Workbench is disconnected");
            client.close().await.expect("close observer");
        });

    wait_for(&mut cx, "an automatic fresh follow generation", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().is_some_and(|session| {
                session.key == key
                    && session.connection == ConnectionState::Online
                    && session.generation > generation
                    && session.title == "Renamed while offline"
            })
        })
    });
    assert_eq!(
        composer.read_with(&cx, super::composer::Composer::input_state),
        draft
    );
    assert_eq!(
        draft.read_with(&cx, |draft, _| draft.value()),
        "Unsent across reconnect"
    );
    view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().unwrap();
        assert_eq!(host.local.runtime().id(), watchdog);
        assert_eq!(host.sessions.borrow().len(), 1);
    });
}

fn open_two_online_sessions(
    cx: &mut TestAppContext,
    directory: &TestDirectory,
) -> (VisualTestContext, Entity<Workbench>, SessionKey, SessionKey) {
    let second_project = directory.path.join("second");
    fs::create_dir(&second_project).expect("create second project");
    let (handle, view) = open_cold_start(cx, cold_start_config(directory));
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "the first Session", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.connection == ConnectionState::Online)
        })
    });
    let first = current_key(&view, &cx);

    open_project_path(&mut cx, &view, &second_project);
    wait_for(&mut cx, "the second online Session", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().is_some_and(|session| {
                session.key != first && session.connection == ConnectionState::Online
            })
        })
    });
    let second = current_key(&view, &cx);
    (cx, view, first, second)
}

fn connect_without_snapshot_and_assert_offline_cache(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    key: &SessionKey,
) -> (
    mpsc::Sender<TransportEvent>,
    mpsc::Receiver<TransportCommand>,
) {
    let generation = view.read_with(cx, |view, _| {
        view.projection
            .session(key)
            .expect("cached Session")
            .generation
    });
    let channels = cx.update(|window, cx| {
        let (command_sender, command_receiver) = mpsc::channel(1);
        let (event_sender, event_receiver) = mpsc::channel(1);
        event_sender
            .try_send(TransportEvent::Connected {
                client_id: "controlled-reconnect".to_owned(),
            })
            .expect("queue controlled transport connection");
        view.update(cx, |view, cx| {
            let project_title = view
                .projection
                .session(key)
                .expect("cached Session")
                .project_title
                .clone();
            let bridge = HostSessionBridge::new(
                key.clone(),
                project_title,
                generation,
                command_sender,
                event_receiver,
            );
            view.host
                .as_ref()
                .expect("active Host")
                .sessions
                .borrow_mut()
                .get_mut(key)
                .expect("active Session")
                .replace_bridge_for_test(bridge);
            // No FollowFrame snapshot is sent: this is exactly the authenticated
            // transport interval in which only the cached Session is available.
            view.drain_session(key, window, cx);
        });
        window.render_frame(cx);
        window.render_frame(cx);
        (event_sender, command_receiver)
    });
    assert!(view.read_with(cx, |view, _| {
        view.host_access == Some(HostAccessState::Connected(HostMode::Private))
            && view
                .projection
                .sessions
                .iter()
                .all(|session| session.connection == ConnectionState::Offline)
    }));
    assert_host_access(
        view,
        cx,
        HostAccessState::Connected(HostMode::Private),
        "Connected · Host mode: private · Session offline",
    );
    channels
}

#[gpui_kit::test]
fn real_host_access_aggregates_sessions_and_recovers(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("host-access-aggregation");
    let (mut cx, view, first, second) = open_two_online_sessions(cx, &directory);
    render(&mut cx);
    assert_host_access(
        &view,
        &mut cx,
        HostAccessState::Connected(HostMode::Private),
        "Connected · Host mode: private",
    );

    cx.update(|_, cx| {
        view.update(cx, |view, _| {
            view.host.as_ref().unwrap().sessions.borrow()[&second]
                .transport
                .request_close();
        });
    });
    wait_for(&mut cx, "one offline Session with an online Host", |cx| {
        view.read_with(cx, |view, _| {
            view.host_access == Some(HostAccessState::Connected(HostMode::Private))
                && view
                    .projection
                    .session(&first)
                    .is_some_and(|session| session.connection == ConnectionState::Online)
                && view.current_projection().is_some_and(|session| {
                    session.key == second && session.connection == ConnectionState::Offline
                })
        })
    });
    render(&mut cx);
    assert_host_access(
        &view,
        &mut cx,
        HostAccessState::Connected(HostMode::Private),
        "Connected · Host mode: private · Session offline",
    );

    cx.update(|_, cx| {
        view.update(cx, |view, _| {
            view.host.as_ref().unwrap().sessions.borrow()[&first]
                .transport
                .request_close();
        });
    });
    wait_for(&mut cx, "all Sessions to become Offline", |cx| {
        view.read_with(cx, |view, _| {
            view.host_access == Some(HostAccessState::Offline(Some(HostMode::Private)))
                && view.projection.sessions.len() == 2
                && view
                    .projection
                    .sessions
                    .iter()
                    .all(|session| session.connection == ConnectionState::Offline)
        })
    });
    render(&mut cx);
    assert_host_access(
        &view,
        &mut cx,
        HostAccessState::Offline(Some(HostMode::Private)),
        "Offline · Host mode: private · Host actions unavailable",
    );

    let _controlled_transport =
        connect_without_snapshot_and_assert_offline_cache(&mut cx, &view, &second);
    wait_for(&mut cx, "a real fresh online Session snapshot", |cx| {
        view.read_with(cx, |view, _| {
            view.projection
                .session(&first)
                .is_some_and(|session| session.connection == ConnectionState::Online)
        })
    });
}

#[gpui_kit::test]
fn failed_project_open_preserves_the_path_and_current_session(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("project-open-failure");
    let config = cold_start_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "the initial Host snapshot", |cx| {
        view.read_with(cx, |view, _| view.project_form_state().1)
    });
    let initial = current_key(&view, &cx);
    let missing = directory.path.join("does-not-exist");
    open_project_path(&mut cx, &view, &missing);
    wait_for(&mut cx, "the Host's rejected project path", |cx| {
        view.read_with(cx, |view, _| {
            let (opening, _, notice) = view.project_form_state();
            !opening && notice.is_some_and(|notice| notice.contains("project/open"))
        })
    });
    let focus = view.read_with(&cx, |view, cx| {
        let sidebar = view.navigation.read(cx);
        assert_eq!(sidebar.project_path(cx), missing.to_str().unwrap());
        sidebar.project_path_focus(cx)
    });
    cx.update(|window, _| assert!(focus.is_focused(window)));
    assert_eq!(current_key(&view, &cx), initial);

    fs::create_dir(&missing).expect("prepare a valid retry path");
    cx.update(|window, cx| {
        window.render_frame(cx);
        window.click("project-open", cx);
        view.update(cx, super::Workbench::open_worktree_diff);
    });
    wait_for(
        &mut cx,
        "successful open without overriding Diff navigation",
        |cx| {
            view.read_with(cx, |view, _| {
                !view.project_form_state().0 && view.projection.sessions.len() == 2
            })
        },
    );
    assert!(view.read_with(&cx, |view, _| {
        view.review_rail
            .as_ref()
            .is_some_and(|rail| rail.source == initial)
    }));
}

fn select_model_effort_from_menu(
    cx: &mut VisualTestContext,
    model_focus: &gpui_kit::FocusHandle,
    down_presses: usize,
    click_index: usize,
    assert_submenu: impl FnOnce(&mut gpui_kit::Window),
) {
    render(cx);
    cx.update(|window, cx| {
        window.focus(model_focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        for _ in 0..down_presses {
            menu.press("down", cx);
        }
        menu.press("enter", cx);
        window.render_frame(cx);
        assert_submenu(window);
        window.within("submenu").click(click_index, cx);
    });
    render(cx);
}

#[gpui_kit::test]
fn real_host_composer_sends_and_dispatches_locally_queued_text(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("model-selection");
    let config = model_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "both Host model routes", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.models.len() == 2)
        })
    });
    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let input = composer.read_with(&cx, super::composer::Composer::input_state);
    let model_focus = composer.read_with(&cx, super::composer::Composer::menu_focus);
    render(&mut cx);
    cx.update(|window, _| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Metis Shared · Metis Reasoning + Low")
        );
    });
    select_model_effort_from_menu(&mut cx, &model_focus, 2, 1, |window| {
        assert_eq!(window.within("submenu").find(0usize).checked(), Some(true));
    });
    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Metis Shared · Metis Reasoning + High")
        );
        input.update(cx, |input, cx| {
            input.set_value("METIS_MODEL_HOLD 第一条", window, cx);
        });
    });
    render(&mut cx);
    cx.update(|window, cx| window.click("composer-submit", cx));
    wait_for(&mut cx, "an accepted prompt and a held Host turn", |cx| {
        input.read_with(cx, |input, _| input.value().is_empty())
            && view.read_with(cx, |view, _| view.current_projection().is_some_and(|session| {
                session.execution == ExecutionState::Running && session.items.iter().any(|item| {
                    matches!(item, TimelineItem::User { text, .. } if text.as_ref() == "METIS_MODEL_HOLD 第一条")
                })
            }))
    });

    select_model_effort_from_menu(&mut cx, &model_focus, 1, 4, |window| {
        let submenu = window.within("submenu");
        assert_eq!(submenu.find(0usize).label(), Some("Metis Reasoning"));
        assert_eq!(submenu.find(1usize).checked(), Some(true));
        assert_eq!(submenu.find(3usize).label(), Some("Metis Plain"));
        assert_eq!(submenu.find(4usize).checked(), Some(false));
    });
    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Metis Shared · Metis Plain")
        );
        input.update(cx, |input, cx| {
            input.set_value("第二条，进入本地队列", window, cx);
        });
    });
    render(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(window.find("composer-submit").label(), Some("Queue"));
        window.click("composer-submit", cx);
    });
    wait_for(
        &mut cx,
        "Host-owned queue item rendered via observeState",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection()
                    .is_some_and(|session| session.queue.len() == 1)
            })
        },
    );
    render(&mut cx);
    cx.update(|window, _| assert!(window.try_find("session-queue").is_some()));
    assert_host_inbox_contains(&view, &cx, "第二条，进入本地队列");

    fs::write(directory.path.join("metis-test-model.release"), "").expect("release held turn");
    wait_for(&mut cx, "the direct and queued model replies", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().is_some_and(|session| {
                session.execution == ExecutionState::Succeeded
                    && session
                        .items
                        .iter()
                        .filter(|item| matches!(item, TimelineItem::Model { .. }))
                        .count()
                        == 2
            })
        })
    });
    assert_fixture_replies(&view, &cx);
}

#[gpui_kit::test]
fn real_host_unavailable_default_falls_back_to_first_available_model(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("model-default-fallback");
    let config =
        model_fixture_config_with_default(&directory, "deepseek-official", "deepseek-flash");
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(
        &mut cx,
        "fallback model selection from Host catalog",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection()
                    .is_some_and(|session| session.models.len() == 2)
            })
        },
    );
    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let input = composer.read_with(&cx, super::composer::Composer::input_state);
    render(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Metis Shared · Metis Reasoning + Low")
        );
        input.update(cx, |input, cx| {
            input.set_value("fallback send", window, cx);
        });
    });
    render(&mut cx);
    cx.update(|window, cx| {
        assert_ne!(window.find("composer-submit").disabled(), Some(true));
        window.click("composer-submit", cx);
    });
    wait_for(&mut cx, "reply from fallback model", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().is_some_and(|session| {
                session.execution == ExecutionState::Succeeded
                    && session.items.iter().any(|item| {
                        matches!(item, TimelineItem::Model { markdown, .. }
                            if markdown.as_ref().contains("Route: `metis-model-reasoning/metis-shared`")
                                && markdown.as_ref().contains("Effort: `low`")
                                && markdown.as_ref().contains("Prompt: fallback send"))
                    })
            })
        })
    });
}

#[gpui_kit::test]
fn real_host_provider_failure_surfaces_in_model_selector(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("model-provider-failure");
    let failing_fixture = directory.path.join("failing-provider-fixture.mjs");
    fs::write(
        &failing_fixture,
        r#"class FailingAdapter {
  providerInfo(id) {
    return { id, name: "Failing Provider" };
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
  async listModels() {
    throw new Error("missing API key");
  }
}
export const inject = ["llm"];
export function apply(ctx) {
  ctx.llm.registerAdapter(["metis-failing"], new FailingAdapter());
}
"#,
    )
    .expect("write failing provider fixture");
    let config = model_fixture_config_with_plugins(
        &directory,
        "metis-model-reasoning",
        "metis-shared",
        &[("metis-test-failing-model", failing_fixture)],
    );
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(
        &mut cx,
        "Host catalog with partial provider failure",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection()
                    .is_some_and(|session| session.models.len() == 2)
            })
        },
    );
    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let model_focus = composer.read_with(&cx, super::composer::Composer::menu_focus);
    render(&mut cx);
    cx.update(|window, cx| {
        window.focus(&model_focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).label(), Some("Model"));
        assert_eq!(menu.find(1usize).label(), Some("Effort"));
        assert_eq!(menu.find(3usize).label(), Some("1 provider failed"));
        assert_eq!(
            menu.find(4usize).label(),
            Some("Failing Provider: missing API key")
        );
        window.press("escape", cx);
    });
}

#[gpui_kit::test]
fn real_host_assistant_streams_before_settlement(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("assistant-stream");
    let config = model_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "the Host model catalog", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| !session.models.is_empty())
        })
    });
    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let input = composer.read_with(&cx, super::composer::Composer::input_state);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_value("METIS_MODEL_HOLD 流式", window, cx);
        });
    });
    render(&mut cx);
    let started = Instant::now();
    cx.update(|window, cx| window.click("composer-submit", cx));
    wait_for(&mut cx, "the first streamed Assistant chunk", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().is_some_and(|session| {
                session.execution == ExecutionState::Running
                    && session.items.iter().any(|item| {
                        matches!(item, TimelineItem::Model { id, markdown }
                            if id.starts_with("stream:") && markdown.as_ref().contains("Prompt: METIS_MODEL_HOLD 流式"))
                    })
            })
        })
    });
    render(&mut cx);
    cx.update(|window, _| {
        let painted = test_support::texts(window);
        assert!(
            painted
                .iter()
                .any(|text| text.text().contains("Metis model fixture")),
            "the first chunk must be painted before release"
        );
        assert!(
            painted.iter().any(|text| text.text().contains("Prompt:")),
            "the streamed prompt must be painted before release"
        );
    });
    let first_visible = started.elapsed();
    eprintln!(
        "P0-1 first visible Assistant chunk: {} ms",
        first_visible.as_millis()
    );

    fs::write(directory.path.join("metis-test-model.release"), "").expect("release held turn");
    wait_for(&mut cx, "the durable Assistant settlement", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().is_some_and(|session| {
                session.execution == ExecutionState::Succeeded
                    && session.items.iter().any(|item| {
                        matches!(item, TimelineItem::Model { markdown, .. }
                            if markdown.as_ref().contains("Prompt: METIS_MODEL_HOLD 流式"))
                    })
            })
        })
    });
    view.read_with(&cx, |view, _| {
        let session = view.current_projection().expect("Session projection");
        let replies = session
            .items
            .iter()
            .filter_map(|item| match item {
                TimelineItem::Model { id, markdown } => Some((id, markdown)),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(
            replies.len(),
            1,
            "the stream must collapse into one message"
        );
        assert!(!replies[0].0.starts_with("stream:"));
    });
}

fn assert_fixture_replies(view: &Entity<Workbench>, cx: &VisualTestContext) {
    view.read_with(cx, |view, _| {
        let session = view.current_projection().expect("Session projection");
        let replies: Vec<_> = session
            .items
            .iter()
            .filter_map(|item| {
                if let TimelineItem::Model { markdown, .. } = item {
                    Some(markdown.as_ref())
                } else {
                    None
                }
            })
            .collect();
        assert!(
            replies[0].contains("`metis-model-reasoning/metis-shared`\n\nEffort: `high`"),
            "{}",
            replies[0]
        );
        assert!(
            replies[1].contains(
                "`metis-model-plain/metis-shared`\n\nEffort: `none`\n\nPrompt: 第二条，进入本地队列"
            ),
            "{}",
            replies[1]
        );
        assert_eq!(session.queue, []);
    });
}

fn assert_host_inbox_contains(
    view: &Entity<Workbench>,
    cx: &VisualTestContext,
    expected_text: &str,
) {
    let (url, id) = view.read_with(cx, |view, _| {
        let host = view.host.as_ref().expect("active Host");
        (
            host.local.runtime().auth_url().to_owned(),
            host.local.session_id().expect("initial session").to_owned(),
        )
    });
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let client = DshClient::connect(&url, DshClientConfig::default())
            .await
            .expect("test observer");
        let state = client.state(&id).await.expect("read Host inbox");
        assert_eq!(state["running"], true);
        let queue = state["queue"].as_array().expect("Host queue array");
        assert_eq!(queue.len(), 1, "expected one Host queued item: {queue:?}");
        assert_eq!(queue[0]["content"][0]["text"], expected_text);
        let rpc_id = queue[0]["rpcId"].as_str().expect("client-tagged rpcId");
        assert!(
            rpc_id.starts_with("metis:"),
            "expected metis:<deviceId>:<seq> tag, got {rpc_id}"
        );
        client.close().await.expect("close observer");
    });
}

#[gpui_kit::test]
fn cold_start_failure_stays_offline_and_retains_the_stable_home(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("failure");
    let mut config = cold_start_config(&directory);
    config
        .local_runtime_mut()
        .expect("local runtime")
        .metis_executable = directory.path.join("missing-metis");
    let home = config.local_runtime().expect("local runtime").home.clone();
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "the startup failure", |cx| {
        view.read_with(cx, |view, _| {
            view.status_notice
                .as_ref()
                .is_some_and(|notice| notice.as_str().contains("Local Host startup failed"))
        })
    });
    assert!(view.read_with(&cx, |view, _| view.projection.sessions.is_empty()));
    render(&mut cx);
    assert_host_access(
        &view,
        &mut cx,
        HostAccessState::Offline(None),
        "Offline · Host actions unavailable",
    );
    assert!(home.is_dir());
    assert!(!home.join(metis::headless::CONNECTION_FILE_NAME).exists());
    assert_eq!(
        run_artifacts(&home).expect("read retained stable home"),
        Vec::<PathBuf>::new()
    );
}

#[gpui_kit::test]
fn closing_before_startup_finishes_still_cleans_up_the_late_result(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("close-during-startup");
    let config = cold_start_config(&directory);
    let home = config.local_runtime().expect("local runtime").home.clone();
    let completed = COLD_START_RESULTS.with(std::cell::Cell::get);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.remove_window());
    drop(view);
    let deadline = Instant::now() + WAIT;
    loop {
        cx.run_until_parked();
        if COLD_START_RESULTS.with(std::cell::Cell::get) > completed
            && !home.join(metis::headless::CONNECTION_FILE_NAME).exists()
            && run_artifacts(&home).expect("read stable parent").is_empty()
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "timed out cleaning a late cold-start result"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(home.is_dir());
}

fn await_workbench_task<T: 'static>(
    cx: &mut VisualTestContext,
    what: &str,
    task: gpui_kit::Task<T>,
) -> T {
    let slot = std::rc::Rc::new(std::cell::RefCell::new(None));
    let output = std::rc::Rc::clone(&slot);
    cx.spawn(async move |_| {
        let value = task.await;
        *output.borrow_mut() = Some(value);
    })
    .detach();
    wait_for(cx, what, |_| slot.borrow().is_some());
    slot.borrow_mut().take().expect("task completed")
}

fn spawn_discovery_stub() -> (std::net::SocketAddr, std::thread::JoinHandle<()>) {
    use std::io::{Read as _, Write as _};

    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind discovery stub");
    let addr = listener.local_addr().expect("discovery stub addr");
    let handle = std::thread::spawn(move || {
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().expect("accept discovery stub connection");
            let mut request_bytes = Vec::new();
            let mut chunk = [0u8; 1024];
            loop {
                match stream.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        request_bytes.extend_from_slice(&chunk[..n]);
                        if request_bytes.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                    Err(err) => panic!("read discovery stub request: {err}"),
                }
            }
            let request = String::from_utf8_lossy(&request_bytes);
            let request_line = request.lines().next().unwrap_or_default();
            let (status, body) = if request_line.starts_with("GET /v1/models ") {
                (
                    "200 OK",
                    r#"{"data":[{"id":"bridge-discovered-model","name":"Bridge Discovered Model"}]}"#,
                )
            } else {
                ("401 Unauthorized", r#"{"error":"unauthorized"}"#)
            };
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            stream
                .write_all(response.as_bytes())
                .expect("write discovery stub response");
        }
    });
    (addr, handle)
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Keep the real-Host settings/credentials/discovery assertions together.
fn provider_bridge_real_host_settings_credentials_discovery_and_conflict(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("provider-bridge-config");
    let (handle, view) = open_cold_start(cx, cold_start_config(&directory));
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "online Workbench session", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.connection == ConnectionState::Online)
        })
    });

    assert!(
        view.read_with(&cx, |view, _| {
            view.host_access()
                .is_some_and(HostAccessState::is_connected)
        }),
        "HostAccessState must report connected"
    );

    let providers_task = view.update(&mut cx, |view, cx| view.list_configurable_providers(cx));
    let providers = await_workbench_task(&mut cx, "configurable providers", providers_task)
        .expect("list_configurable_providers succeeds");
    assert!(
        providers.iter().any(|p| p.provider == "deepseek-official"),
        "{providers:?}"
    );
    assert!(
        !providers.iter().any(|p| p.provider == "deepseek-account"),
        "deepseek-account must stay disabled"
    );

    let describe_task = view.update(&mut cx, |view, cx| view.describe_host_settings(cx));
    let settings = await_workbench_task(&mut cx, "describe settings", describe_task)
        .expect("describe_host_settings succeeds");
    assert!(settings.writable);
    let pi_ai = settings
        .namespaces
        .iter()
        .find(|ns| ns.ns == "llm-pi-ai")
        .expect("llm-pi-ai namespace present");
    let initial_revision = pi_ai.revision;

    let cred_ref = "ACME_BRIDGE_CRED_TEST_KEY";
    let cred_secret = "opaque-bridge-secret-value-44556677";
    let set_task = view.update(&mut cx, |view, cx| {
        view.set_host_credential(cred_ref.to_owned(), cred_secret.to_owned(), cx)
    });
    await_workbench_task(&mut cx, "set credential", set_task)
        .expect("set_host_credential succeeds");

    let cred_desc_task = view.update(&mut cx, |view, cx| {
        view.describe_host_credentials(vec![cred_ref.to_owned()], cx)
    });
    let creds = await_workbench_task(&mut cx, "describe credentials", cred_desc_task)
        .expect("describe_host_credentials succeeds");
    let info = creds.get(cred_ref).expect("stored credential info");
    assert!(info.configured);
    assert_eq!(info.source.as_deref(), Some("file"));
    assert!(info.writable);
    assert!(info.masked.as_deref().is_some_and(|m| !m.is_empty()));
    assert!(
        !format!("{info:?}").contains(cred_secret),
        "CredentialInfo must never contain the raw secret"
    );

    // Invalid credential reference failure must still redact the raw secret.
    let invalid_set_task = view.update(&mut cx, |view, cx| {
        view.set_host_credential("bad-ref!".to_owned(), cred_secret.to_owned(), cx)
    });
    let invalid_err =
        await_workbench_task(&mut cx, "rejected invalid credential", invalid_set_task)
            .expect_err("invalid credential ref must fail");
    let rendered = format!("{invalid_err:?} {invalid_err}");
    assert!(
        !rendered.contains(cred_secret),
        "credential error leaked secret: {rendered}"
    );

    // Discover models against a loopback stub and verify error redaction on an
    // opaque secret that does not match built-in key regexes.
    let (stub_addr, stub_handle) = spawn_discovery_stub();
    let discovery_secret = "opaque-bridge-discovery-secret-99887766";
    let discover_task = view.update(&mut cx, |view, cx| {
        view.discover_host_models(
            "llm-pi-ai".to_owned(),
            ModelDiscoveryRequest {
                provider: None,
                base_url: Some(format!("http://{stub_addr}/v1")),
                api: Some("openai-completions".to_owned()),
                api_key: Some(discovery_secret.to_owned()),
            },
            cx,
        )
    });
    let discovered = await_workbench_task(&mut cx, "discover models", discover_task)
        .expect("discover_host_models succeeds");
    assert_eq!(discovered.len(), 1);
    assert_eq!(discovered[0].id, "bridge-discovered-model");

    let fail_discover_task = view.update(&mut cx, |view, cx| {
        view.discover_host_models(
            "llm-pi-ai".to_owned(),
            ModelDiscoveryRequest {
                provider: None,
                base_url: Some(format!("http://{stub_addr}/fail/{discovery_secret}")),
                api: Some("openai-completions".to_owned()),
                api_key: Some(discovery_secret.to_owned()),
            },
            cx,
        )
    });
    let discover_err = await_workbench_task(&mut cx, "failing discover models", fail_discover_task)
        .expect_err("failing discovery endpoint must error");
    let rendered_discover = format!("{discover_err:?} {discover_err}");
    assert!(
        !rendered_discover.contains(discovery_secret),
        "discover_host_models error leaked secret: {rendered_discover}"
    );
    stub_handle.join().expect("join discovery stub");

    // Advance llm-pi-ai revision with valid expectedRevision, then trigger a stale conflict.
    let update_task = view.update(&mut cx, |view, cx| {
        view.update_host_settings(
            "llm-pi-ai".to_owned(),
            json!({
                "providers": {
                    "acme-conflict-probe": {
                        "displayName": "Acme Probe",
                        "api": "openai-completions",
                        "baseURL": "https://probe.acme.example/v1",
                        "models": [{ "id": "probe-model" }]
                    }
                }
            }),
            Some(initial_revision),
            cx,
        )
    });
    let updated = await_workbench_task(&mut cx, "update llm-pi-ai", update_task)
        .expect("update_host_settings with matching expected_revision succeeds");
    assert!(updated.revision > initial_revision);

    let stale_update_task = view.update(&mut cx, |view, cx| {
        view.update_host_settings(
            "llm-pi-ai".to_owned(),
            json!({ "providers": {} }),
            Some(initial_revision),
            cx,
        )
    });
    let stale_err = await_workbench_task(&mut cx, "stale update conflict", stale_update_task)
        .expect_err("stale expected_revision must fail");
    let conflict = stale_err
        .revision_conflict()
        .expect("stale update must surface RevisionConflict");
    assert_eq!(conflict.ns, "llm-pi-ai");
    assert_eq!(conflict.expected, Some(initial_revision));
    assert_eq!(conflict.actual, Some(updated.revision));

    let stale_mutate_task = view.update(&mut cx, |view, cx| {
        view.mutate_host_settings(
            "llm-pi-ai".to_owned(),
            vec![SettingsPathOp::Unset {
                path: vec!["providers".to_owned(), "acme-conflict-probe".to_owned()],
            }],
            Some(initial_revision),
            cx,
        )
    });
    let stale_mutate_err =
        await_workbench_task(&mut cx, "stale mutate conflict", stale_mutate_task)
            .expect_err("stale mutate must fail");
    assert_eq!(
        stale_mutate_err
            .revision_conflict()
            .expect("stale mutate conflict")
            .actual,
        Some(updated.revision)
    );

    // Mutate with the current revision succeeds.
    let mutate_task = view.update(&mut cx, |view, cx| {
        view.mutate_host_settings(
            "llm-pi-ai".to_owned(),
            vec![SettingsPathOp::Unset {
                path: vec!["providers".to_owned(), "acme-conflict-probe".to_owned()],
            }],
            Some(updated.revision),
            cx,
        )
    });
    let mutated = await_workbench_task(&mut cx, "mutate unset probe", mutate_task)
        .expect("mutate with current revision succeeds");
    assert!(mutated.revision > updated.revision);

    // Unset credential returns it to unconfigured.
    let unset_task = view.update(&mut cx, |view, cx| {
        view.unset_host_credential(cred_ref.to_owned(), cx)
    });
    await_workbench_task(&mut cx, "unset credential", unset_task)
        .expect("unset_host_credential succeeds");
    let after_unset_task = view.update(&mut cx, |view, cx| {
        view.describe_host_credentials(vec![cred_ref.to_owned()], cx)
    });
    let after_unset = await_workbench_task(&mut cx, "describe after unset", after_unset_task)
        .expect("describe_host_credentials after unset");
    assert!(!after_unset[cred_ref].configured);
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Verifies multi-bridge catalog broadcast without reconnect end-to-end.
fn provider_bridge_real_host_broadcasts_catalog_refresh_to_all_active_bridges_without_reconnect(
    cx: &mut TestAppContext,
) {
    let directory = TestDirectory::new("provider-bridge-broadcast");
    let (mut cx, view, first, second) = open_two_online_sessions(cx, &directory);
    wait_for(&mut cx, "both sessions initial catalogs ready", |cx| {
        view.read_with(cx, |view, _| {
            let host = view.host.as_ref().expect("active Host");
            let sessions = host.sessions.borrow();
            sessions.len() == 2
                && sessions
                    .values()
                    .all(|active| active.bridge.catalog_ready())
        })
    });

    let (first_gen_before, second_gen_before) = view.read_with(&cx, |view, _| {
        (
            view.projection
                .session(&first)
                .expect("first projection")
                .generation,
            view.projection
                .session(&second)
                .expect("second projection")
                .generation,
        )
    });
    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let input = composer.read_with(&cx, super::composer::Composer::input_state);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_value("keep draft across catalog refresh", window, cx);
        });
    });

    let route_v1 = ModelRoute {
        provider: "acme-bridge-gateway".to_owned(),
        model: "acme-bridge-coder".to_owned(),
    };
    let cred_ref = "ACME_BRIDGE_GATEWAY_API_KEY";
    let cred_task = view.update(&mut cx, |view, cx| {
        view.set_host_credential(
            cred_ref.to_owned(),
            "sk-acme-bridge-gateway-secret-123456".to_owned(),
            cx,
        )
    });
    await_workbench_task(&mut cx, "save bridge gateway credential", cred_task)
        .expect("set_host_credential succeeds");

    let update_task = view.update(&mut cx, |view, cx| {
        view.update_host_settings(
            "llm-pi-ai".to_owned(),
            json!({
                "providers": {
                    "acme-bridge-gateway": {
                        "displayName": "Acme Bridge Gateway",
                        "apiKeyEnv": cred_ref,
                        "api": "openai-completions",
                        "baseURL": "https://bridge.acme.example/v1",
                        "models": [{
                            "id": "acme-bridge-coder",
                            "name": "Acme Bridge Coder",
                            "contextWindow": 131_072,
                            "maxTokens": 16_384
                        }]
                    }
                }
            }),
            None,
            cx,
        )
    });
    await_workbench_task(&mut cx, "save bridge gateway settings", update_task)
        .expect("update_host_settings succeeds");

    let default_task = view.update(&mut cx, |view, cx| {
        view.mutate_host_settings(
            "agent-default-model".to_owned(),
            vec![
                SettingsPathOp::Set {
                    path: vec!["provider".to_owned()],
                    value: json!("acme-bridge-gateway"),
                },
                SettingsPathOp::Set {
                    path: vec!["model".to_owned()],
                    value: json!("acme-bridge-coder"),
                },
            ],
            None,
            cx,
        )
    });
    await_workbench_task(&mut cx, "save bridge default model", default_task)
        .expect("mutate_host_settings succeeds");

    let expected_selection = ModelSelection {
        route: route_v1.clone(),
        effort: None,
    };
    // Both the background Session (`first`) and foreground Session (`second`)
    // must receive the refreshed catalog automatically without reconnecting.
    wait_for(
        &mut cx,
        "both active bridges receive refreshed ModelCatalog",
        |cx| {
            view.read_with(cx, |view, _| {
                [&first, &second].into_iter().all(|key| {
                    view.projection.session(key).is_some_and(|session| {
                        session.models.iter().any(|model| model.route == route_v1)
                            && session.initial_selection.as_ref() == Some(&expected_selection)
                    })
                })
            })
        },
    );

    view.read_with(&cx, |view, _| {
        assert_eq!(
            view.projection.session(&first).expect("first").generation,
            first_gen_before,
            "background bridge must not reconnect on catalog refresh"
        );
        assert_eq!(
            view.projection.session(&second).expect("second").generation,
            second_gen_before,
            "foreground bridge must not reconnect on catalog refresh"
        );
    });
    render(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Acme Bridge Coder")
        );
        assert_eq!(
            input.read(cx).value().as_str(),
            "keep draft across catalog refresh"
        );
    });

    // Also verify ActiveHost direct methods return the updated state and
    // broadcast_model_catalog_refresh reaches both live bridges.
    view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().expect("active Host");
        assert_eq!(host.connection(), ConnectionState::Online);
        assert_eq!(host.broadcast_model_catalog_refresh(), 2);
        let creds = host
            .describe_credentials(&[cred_ref])
            .expect("ActiveHost describe_credentials");
        assert!(creds[cred_ref].configured);
    });

    // Unsetting the credential broadcasts another refresh removing the provider's model.
    let unset_task = view.update(&mut cx, |view, cx| {
        view.unset_host_credential(cred_ref.to_owned(), cx)
    });
    await_workbench_task(&mut cx, "unset bridge gateway credential", unset_task)
        .expect("unset_host_credential succeeds");

    wait_for(
        &mut cx,
        "both active bridges drop unauthenticated provider model after credential unset",
        |cx| {
            view.read_with(cx, |view, _| {
                [&first, &second].into_iter().all(|key| {
                    view.projection.session(key).is_some_and(|session| {
                        !session.models.iter().any(|model| model.route == route_v1)
                    })
                })
            })
        },
    );
    view.read_with(&cx, |view, _| {
        assert_eq!(
            view.projection.session(&first).expect("first").generation,
            first_gen_before
        );
        assert_eq!(
            view.projection.session(&second).expect("second").generation,
            second_gen_before
        );
    });
}

#[gpui_kit::test]
fn provider_bridge_offline_workbench_reports_offline_for_host_config_calls(
    cx: &mut TestAppContext,
) {
    let directory = TestDirectory::new("provider-bridge-offline");
    let mut config = cold_start_config(&directory);
    config
        .local_runtime_mut()
        .expect("local runtime")
        .metis_executable = directory.path.join("missing-metis");
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "startup failure offline state", |cx| {
        view.read_with(cx, |view, _| {
            view.host_access() == Some(&HostAccessState::Offline(None))
        })
    });

    let tasks = view.update(&mut cx, |view, cx| {
        assert_eq!(view.broadcast_model_catalog_refresh(), 0);
        (
            view.describe_host_settings(cx),
            view.update_host_settings("llm-pi-ai".to_owned(), json!({}), None, cx),
            view.mutate_host_settings("llm-pi-ai".to_owned(), Vec::new(), None, cx),
            view.describe_host_credentials(vec!["OPENAI_API_KEY".to_owned()], cx),
            view.set_host_credential("OPENAI_API_KEY".to_owned(), "secret".to_owned(), cx),
            view.unset_host_credential("OPENAI_API_KEY".to_owned(), cx),
            view.list_configurable_providers(cx),
            view.discover_host_models("llm-pi-ai".to_owned(), ModelDiscoveryRequest::default(), cx),
        )
    });
    assert!(
        await_workbench_task(&mut cx, "offline describe_settings", tasks.0)
            .expect_err("offline")
            .is_offline()
    );
    assert!(
        await_workbench_task(&mut cx, "offline update_settings", tasks.1)
            .expect_err("offline")
            .is_offline()
    );
    assert!(
        await_workbench_task(&mut cx, "offline mutate_settings", tasks.2)
            .expect_err("offline")
            .is_offline()
    );
    assert!(
        await_workbench_task(&mut cx, "offline describe_credentials", tasks.3)
            .expect_err("offline")
            .is_offline()
    );
    assert!(
        await_workbench_task(&mut cx, "offline set_credential", tasks.4)
            .expect_err("offline")
            .is_offline()
    );
    assert!(
        await_workbench_task(&mut cx, "offline unset_credential", tasks.5)
            .expect_err("offline")
            .is_offline()
    );
    assert!(
        await_workbench_task(&mut cx, "offline list_configurable_providers", tasks.6)
            .expect_err("offline")
            .is_offline()
    );
    assert!(
        await_workbench_task(&mut cx, "offline discover_models", tasks.7)
            .expect_err("offline")
            .is_offline()
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // End-to-end two-window shared-Host hot-refresh assertions.
fn provider_bridge_real_host_cross_window_broadcast_refreshes_catalog_without_reconnect(
    cx: &mut TestAppContext,
) {
    let directory = TestDirectory::new("provider-bridge-cross-window");
    let second_project = directory.path.join("window-b-project");
    fs::create_dir(&second_project).expect("create second window project");
    let registry = LocalHostRegistry::default();
    let config_a = cold_start_config(&directory);
    let mut config_b = cold_start_config(&directory);
    config_b.project_path = Some(second_project.to_string_lossy().into_owned());

    let (handle_a, view_a) = open_cold_start_shared(cx, config_a, &registry);
    let mut cx_a = visual(handle_a, cx);
    wait_for(&mut cx_a, "window A online with initial catalog", |cx| {
        view_a.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.connection == ConnectionState::Online)
                && view.host.as_ref().is_some_and(|host| {
                    let sessions = host.sessions.borrow();
                    !sessions.is_empty()
                        && sessions
                            .values()
                            .all(|active| active.bridge.catalog_ready())
                })
        })
    });

    let (handle_b, view_b) = open_cold_start_shared(cx, config_b, &registry);
    let mut cx_b = visual(handle_b, cx);
    wait_for(&mut cx_b, "window B online with initial catalog", |cx| {
        view_b.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.connection == ConnectionState::Online)
                && view.host.as_ref().is_some_and(|host| {
                    let sessions = host.sessions.borrow();
                    !sessions.is_empty()
                        && sessions
                            .values()
                            .all(|active| active.bridge.catalog_ready())
                })
        })
    });

    let pid_a = view_a.read_with(&cx_a, |view, _| {
        view.host
            .as_ref()
            .expect("window A host")
            .local
            .runtime()
            .id()
    });
    let pid_b = view_b.read_with(&cx_b, |view, _| {
        view.host
            .as_ref()
            .expect("window B host")
            .local
            .runtime()
            .id()
    });
    assert_eq!(pid_a, pid_b, "both windows must share one private Host");

    let first_gen_before = view_a.read_with(&cx_a, |view, _| {
        view.current_projection()
            .expect("window A projection")
            .generation
    });
    let second_gen_before = view_b.read_with(&cx_b, |view, _| {
        view.current_projection()
            .expect("window B projection")
            .generation
    });

    let route = ModelRoute {
        provider: "acme-cross-window".to_owned(),
        model: "acme-cross-coder".to_owned(),
    };
    let cred_ref = "ACME_CROSS_WINDOW_API_KEY";
    let cred_task = view_a.update(&mut cx_a, |view, cx| {
        view.set_host_credential(
            cred_ref.to_owned(),
            "opaque-cross-window-secret-11223344".to_owned(),
            cx,
        )
    });
    await_workbench_task(&mut cx_a, "window A save credential", cred_task)
        .expect("set_host_credential succeeds");

    let update_task = view_a.update(&mut cx_a, |view, cx| {
        view.update_host_settings(
            "llm-pi-ai".to_owned(),
            json!({
                "providers": {
                    "acme-cross-window": {
                        "displayName": "Acme Cross Window",
                        "apiKeyEnv": cred_ref,
                        "api": "openai-completions",
                        "baseURL": "https://cross.acme.example/v1",
                        "models": [{
                            "id": "acme-cross-coder",
                            "name": "Acme Cross Coder",
                            "contextWindow": 131_072,
                            "maxTokens": 16_384
                        }]
                    }
                }
            }),
            None,
            cx,
        )
    });
    await_workbench_task(&mut cx_a, "window A save provider settings", update_task)
        .expect("update_host_settings succeeds");

    wait_for(&mut cx_a, "window A receives refreshed catalog", |cx| {
        view_a.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.models.iter().any(|model| model.route == route))
        })
    });
    wait_for(
        &mut cx_b,
        "window B receives cross-window refreshed catalog",
        |cx| {
            view_b.read_with(cx, |view, _| {
                view.current_projection()
                    .is_some_and(|session| session.models.iter().any(|model| model.route == route))
            })
        },
    );

    assert_eq!(
        view_a.read_with(&cx_a, |view, _| view
            .current_projection()
            .unwrap()
            .generation),
        first_gen_before,
        "window A must not reconnect on catalog refresh"
    );
    assert_eq!(
        view_b.read_with(&cx_b, |view, _| view
            .current_projection()
            .unwrap()
            .generation),
        second_gen_before,
        "window B must not reconnect on cross-window catalog refresh"
    );

    let unset_task = view_a.update(&mut cx_a, |view, cx| {
        view.unset_host_credential(cred_ref.to_owned(), cx)
    });
    await_workbench_task(&mut cx_a, "window A unset credential", unset_task)
        .expect("unset_host_credential succeeds");

    wait_for(
        &mut cx_a,
        "window A drops model after credential unset",
        |cx| {
            view_a.read_with(cx, |view, _| {
                view.current_projection()
                    .is_some_and(|session| !session.models.iter().any(|model| model.route == route))
            })
        },
    );
    wait_for(
        &mut cx_b,
        "window B drops model after cross-window credential unset",
        |cx| {
            view_b.read_with(cx, |view, _| {
                view.current_projection()
                    .is_some_and(|session| !session.models.iter().any(|model| model.route == route))
            })
        },
    );

    assert_eq!(
        view_a.read_with(&cx_a, |view, _| view
            .current_projection()
            .unwrap()
            .generation),
        first_gen_before
    );
    assert_eq!(
        view_b.read_with(&cx_b, |view, _| view
            .current_projection()
            .unwrap()
            .generation),
        second_gen_before
    );
}

#[cfg(unix)]
struct ReadOnlyDirGuard {
    path: PathBuf,
    original_mode: u32,
}

#[cfg(unix)]
impl ReadOnlyDirGuard {
    fn lock(path: PathBuf) -> Self {
        use std::os::unix::fs::PermissionsExt as _;

        let original_mode = fs::metadata(&path)
            .expect("read directory metadata")
            .permissions()
            .mode();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o500))
            .expect("mark directory read-only");
        Self {
            path,
            original_mode,
        }
    }
}

#[cfg(unix)]
impl Drop for ReadOnlyDirGuard {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt as _;

        let _ = fs::set_permissions(&self.path, fs::Permissions::from_mode(self.original_mode));
    }
}

#[cfg(unix)]
#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Keep real-Host read-only settings and credential assertions together.
fn provider_bridge_real_host_readonly_storage_maps_to_readonly_error(cx: &mut TestAppContext) {
    use metis::session_transport::HostConfigError;

    let directory = TestDirectory::new("provider-bridge-readonly");
    let config = cold_start_config(&directory);
    let profile_dir = config
        .local_runtime()
        .expect("local runtime")
        .home
        .join("host-profile");
    let state_dir = directory.path.join("state");
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "online Workbench session", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.connection == ConnectionState::Online)
        })
    });

    {
        let _profile_ro = ReadOnlyDirGuard::lock(profile_dir);
        let update_task = view.update(&mut cx, |view, cx| {
            view.update_host_settings(
                "llm-pi-ai".to_owned(),
                json!({
                    "providers": {
                        "acme-readonly-probe": {
                            "displayName": "Acme Readonly",
                            "api": "openai-completions",
                            "baseURL": "https://readonly.acme.example/v1",
                            "models": [{ "id": "ro-model" }]
                        }
                    }
                }),
                None,
                cx,
            )
        });
        let update_err =
            await_workbench_task(&mut cx, "readonly update_host_settings", update_task)
                .expect_err("read-only host-profile must reject settings/update");
        assert!(
            matches!(
                update_err,
                HostConfigError::ReadOnly {
                    operation: "settings/update",
                    ..
                }
            ),
            "expected ReadOnly for settings/update on read-only host-profile, got {update_err:?}"
        );

        let mutate_task = view.update(&mut cx, |view, cx| {
            view.mutate_host_settings(
                "llm-pi-ai".to_owned(),
                vec![SettingsPathOp::Set {
                    path: vec![
                        "providers".to_owned(),
                        "acme-readonly-probe".to_owned(),
                        "displayName".to_owned(),
                    ],
                    value: json!("Acme Readonly"),
                }],
                None,
                cx,
            )
        });
        let mutate_err =
            await_workbench_task(&mut cx, "readonly mutate_host_settings", mutate_task)
                .expect_err("read-only host-profile must reject settings/mutate");
        assert!(
            matches!(
                mutate_err,
                HostConfigError::ReadOnly {
                    operation: "settings/mutate",
                    ..
                }
            ),
            "expected ReadOnly for settings/mutate on read-only host-profile, got {mutate_err:?}"
        );

        // Protected-namespace rejections must remain Client errors, not ReadOnly.
        let protected_task = view.update(&mut cx, |view, cx| {
            view.update_host_settings(
                "webserver".to_owned(),
                json!({ "host": "0.0.0.0" }),
                None,
                cx,
            )
        });
        let protected_err =
            await_workbench_task(&mut cx, "protected namespace rejection", protected_task)
                .expect_err("protected webserver namespace must be rejected");
        assert!(
            matches!(
                protected_err,
                HostConfigError::Client {
                    operation: "settings/update",
                    ..
                }
            ),
            "protected namespace must not be misclassified as ReadOnly, got {protected_err:?}"
        );
    }

    {
        let _state_ro = ReadOnlyDirGuard::lock(state_dir);
        let ro_secret = "opaque-readonly-credential-secret-66554433";
        let cred_task = view.update(&mut cx, |view, cx| {
            view.set_host_credential(
                "ACME_READONLY_CRED_TEST_KEY".to_owned(),
                ro_secret.to_owned(),
                cx,
            )
        });
        let cred_err = await_workbench_task(&mut cx, "readonly set_host_credential", cred_task)
            .expect_err("read-only state directory must reject credentials/set");
        assert!(
            matches!(
                cred_err,
                HostConfigError::ReadOnly {
                    operation: "credentials/set",
                    ..
                }
            ),
            "expected ReadOnly for credentials/set on read-only state dir, got {cred_err:?}"
        );
        let rendered = format!("{cred_err:?} {cred_err}");
        assert!(
            !rendered.contains(ro_secret),
            "read-only credential error leaked raw secret: {rendered}"
        );
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // End-to-end real-Host CRUD, discovery, default model, and catalog hot refresh.
fn models_settings_real_host_schema_crud_discovery_default_and_hot_refresh(
    cx: &mut TestAppContext,
) {
    use super::models_settings::{AddProviderMode, NavSection};

    let directory = TestDirectory::new("models-settings-e2e");
    let (handle, view) = open_cold_start(cx, cold_start_config(&directory));
    let mut cx = visual(handle, cx);

    wait_for(
        &mut cx,
        "online Workbench session with catalog ready",
        |cx| {
            view.read_with(cx, |view, _| {
                let online = view
                    .current_projection()
                    .is_some_and(|session| session.connection == ConnectionState::Online);
                let catalog_ready = view.host.as_ref().is_some_and(|host| {
                    let sessions = host.sessions.borrow();
                    !sessions.is_empty() && sessions.values().all(|s| s.bridge.catalog_ready())
                });
                online && catalog_ready
            })
        },
    );

    let (session_key, generation_before) = view.read_with(&cx, |view, _| {
        let current = view.current_projection().expect("active session");
        (current.key.clone(), current.generation)
    });

    // Open ModelsSettingsPanel through the top-bar entry and let Sheet slide-in settle.
    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    cx.executor().advance_clock(Duration::from_millis(200));
    render(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("ModelsSettingsPanel opened");

    wait_for(
        &mut cx,
        "ModelsSettingsPanel real-Host snapshot loaded",
        |cx| {
            panel.read_with(cx, |panel, _| {
                panel.snapshot().is_some() && !panel.is_loading()
            })
        },
    );
    render(&mut cx);

    // Verify real Host namespaces (`llm-pi-ai`, `llm-deepseek`, `agent-default-model`),
    // configurable providers, and credentials metadata were loaded.
    panel.read_with(&cx, |panel, _| {
        let snap = panel.snapshot().expect("snapshot present");
        for expected_ns in ["llm-pi-ai", "llm-deepseek", "agent-default-model"] {
            assert!(
                snap.settings
                    .namespaces
                    .iter()
                    .any(|ns| ns.ns == expected_ns),
                "expected namespace {expected_ns:?} in real Host settings"
            );
        }
        assert!(
            snap.providers
                .iter()
                .any(|p| p.provider == "deepseek-official"),
            "expected deepseek-official in configurable providers"
        );
        assert!(
            !snap
                .providers
                .iter()
                .any(|p| p.provider == "deepseek-account"),
            "deepseek-account must remain excluded"
        );
        assert!(
            !snap.credentials.is_empty(),
            "expected credentials/describe to populate credential info"
        );
        let collected_refs =
            super::models_settings::collect_credential_refs(&snap.settings, &snap.providers);
        assert_eq!(
            snap.credentials.len(),
            collected_refs.len(),
            "loading all providers' credential refs (including >64-ref chunking) must populate every ref"
        );
        assert!(
            snap.credentials.contains_key("GEMINI_API_KEY"),
            "google nativeAuth ref GEMINI_API_KEY must be described"
        );
        assert!(
            snap.credentials.contains_key("HF_TOKEN"),
            "huggingface nativeAuth ref HF_TOKEN must be described"
        );
        assert!(
            !snap.credentials.contains_key("OPENAI_CODEX_API_KEY"),
            "pure-OAuth openai-codex must not invent OPENAI_CODEX_API_KEY"
        );
        // Fresh Host returns built-in pi-ai presets, but the left rail only displays configured
        // providers (not all dormant presets), while dormant presets live in `+ Add provider`.
        let configured_ids = panel.configured_provider_ids();
        let dormant_ids = panel.dormant_catalog_provider_ids();
        assert!(
            configured_ids.iter().any(|id| id == "deepseek-official"),
            "singleton deepseek-official must appear in configured left rail: {configured_ids:?}"
        );
        assert!(
            dormant_ids.len() >= 10,
            "fresh Host must surface dormant built-in catalog presets in + Add provider, got {}",
            dormant_ids.len()
        );
        assert!(
            dormant_ids.iter().any(|id| id == "openai"),
            "expected openai in dormant catalog presets: {dormant_ids:?}"
        );
        assert!(
            !dormant_ids.iter().any(|id| id == "openai-codex"),
            "pure-OAuth openai-codex must be filtered out of Built-in catalog: {dormant_ids:?}"
        );
        assert!(
            !configured_ids.iter().any(|id| id == "openai"),
            "unconfigured openai preset must not clutter left rail: {configured_ids:?}"
        );
    });
    cx.update(|window, _| {
        assert!(
            window
                .try_find("models-nav-provider-deepseek-official")
                .is_some()
        );
        assert!(window.try_find("models-nav-provider-deepseek").is_none());
        assert!(window.try_find("models-nav-provider-openai").is_none());
    });

    // Save `DEEPSEEK_API_KEY` for `deepseek-official` and verify that only ONE DeepSeek
    // (`deepseek-official`) appears in the left rail while `llm-pi-ai`'s `deepseek` preset
    // remains dormant in `Built-in catalog`.
    let deepseek_secret_input = panel.read_with(&cx, |panel, _| panel.secret_input());
    cx.update(|window, cx| {
        window.click("models-nav-provider-deepseek-official", cx);
        window.render_frame(cx);
        deepseek_secret_input.update(cx, |input, cx| {
            input.set_value("sk-deepseek-official-e2e-1234", window, cx);
        });
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    wait_for(
        &mut cx,
        "DEEPSEEK_API_KEY saved for deepseek-official and snapshot reloaded",
        |cx| {
            panel.read_with(cx, |panel, _| {
                !panel.is_saving()
                    && !panel.is_loading()
                    && panel.snapshot().is_some_and(|snap| {
                        snap.credentials
                            .get("DEEPSEEK_API_KEY")
                            .is_some_and(|info| {
                                info.configured && info.source.as_deref() == Some("file")
                            })
                    })
            })
        },
    );
    render(&mut cx);
    panel.read_with(&cx, |panel, _| {
        let deepseek_cred = panel
            .snapshot()
            .and_then(|snap| snap.credentials.get("DEEPSEEK_API_KEY"))
            .expect("DEEPSEEK_API_KEY credential info after saving");
        assert!(deepseek_cred.configured);
        assert_eq!(deepseek_cred.source.as_deref(), Some("file"));
        let configured_ids = panel.configured_provider_ids();
        let dormant_ids = panel.dormant_catalog_provider_ids();
        let configured_deepseek: Vec<&String> = configured_ids
            .iter()
            .filter(|id| id.contains("deepseek"))
            .collect();
        assert_eq!(
            configured_deepseek,
            vec!["deepseek-official"],
            "saving DEEPSEEK_API_KEY must NOT promote dormant llm-pi-ai/deepseek into the left rail: {configured_ids:?}"
        );
        assert!(
            dormant_ids.iter().any(|id| id == "deepseek"),
            "llm-pi-ai/deepseek must remain dormant in Built-in catalog: {dormant_ids:?}"
        );
    });
    cx.update(|window, _| {
        assert!(
            window
                .try_find("models-nav-provider-deepseek-official")
                .is_some()
        );
        assert!(
            window.try_find("models-nav-provider-deepseek").is_none(),
            "duplicate llm-pi-ai/deepseek nav entry must not appear in the left rail"
        );
    });

    // Enable a built-in catalog preset (`openai`) from `+ Add provider` -> `Built-in catalog`
    // WITH a saved API key, verify its upfront endpoint and left-rail promotion, then directly
    // click `Remove provider` (without clicking `Clear key` first) and verify it cleanly unsets
    // both the settings entry and `OPENAI_API_KEY` so `openai` returns to dormant presets.
    cx.update(|window, cx| {
        window.click("models-nav-add-provider", cx);
    });
    render(&mut cx);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.add_mode()),
        AddProviderMode::Catalog
    );
    let catalog_filter = panel.read_with(&cx, |panel, _| panel.catalog_filter_input());
    let preset_secret_input = panel.read_with(&cx, |panel, _| panel.secret_input());
    // Verify `google` resolves `GEMINI_API_KEY` via real Host `nativeAuth`.
    cx.update(|window, cx| {
        catalog_filter.update(cx, |input, cx| input.set_value("google", window, cx));
        window.render_frame(cx);
        window.click("models-catalog-preset-google", cx);
        window.render_frame(cx);
    });
    assert_eq!(
        panel.read_with(
            &cx,
            super::models_settings::ModelsSettingsPanel::live_credential_ref_for_test,
        ),
        Some("GEMINI_API_KEY".to_owned()),
        "real Host google preset must resolve GEMINI_API_KEY from nativeAuth"
    );
    cx.update(|window, cx| {
        catalog_filter.update(cx, |input, cx| input.set_value("openai", window, cx));
        window.render_frame(cx);
        let openai_row = window.find("models-catalog-preset-openai");
        assert!(
            openai_row
                .label()
                .is_some_and(|label| label.contains("http")),
            "catalog preset row must visibly surface defaultBaseURL"
        );
        window.click("models-catalog-preset-openai", cx);
        window.render_frame(cx);
        assert!(window.try_find("models-catalog-selected-form").is_some());
        assert!(
            window
                .try_find("models-catalog-selected-endpoint")
                .is_some()
        );
        preset_secret_input.update(cx, |input, cx| {
            input.set_value("sk-openai-catalog-e2e-remove-1234", window, cx);
        });
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    wait_for(
        &mut cx,
        "built-in catalog preset enabled into left rail",
        |cx| {
            panel.read_with(cx, |panel, _| {
                !panel.is_saving()
                    && !panel.is_loading()
                    && panel.selected_section() == &NavSection::Provider("openai".to_owned())
                    && panel
                        .configured_provider_ids()
                        .iter()
                        .any(|id| id == "openai")
            })
        },
    );
    render(&mut cx);
    cx.update(|window, cx| {
        assert!(window.try_find("models-nav-provider-openai").is_some());
        assert!(window.try_find("models-provider-source-badge").is_some());
        assert!(window.try_find("models-provider-endpoint").is_some());
        assert!(
            window.try_find("models-credential-summary").is_some(),
            "enabled catalog preset must show saved API key summary before direct removal"
        );
        window.click("models-remove-provider", cx);
        window.render_frame(cx);
        window.click("models-remove-confirm", cx);
    });
    wait_for(
        &mut cx,
        "removed built-in catalog preset returns to dormant presets",
        |cx| {
            panel.read_with(cx, |panel, _| {
                !panel.is_saving()
                    && !panel.is_loading()
                    && !panel
                        .configured_provider_ids()
                        .iter()
                        .any(|id| id == "openai")
                    && panel
                        .dormant_catalog_provider_ids()
                        .iter()
                        .any(|id| id == "openai")
            })
        },
    );
    render(&mut cx);

    // Switch to `+ Add provider` -> `Custom provider` and exercise model discovery failure + success against loopback stub.
    cx.update(|window, cx| {
        window.click("models-nav-add-provider", cx);
        window.render_frame(cx);
        window.click("models-add-mode-custom", cx);
    });
    render(&mut cx);

    let (stub_addr, stub_handle) = spawn_discovery_stub();
    let provider_id = "acme-ui-gateway";
    let model_id = "bridge-discovered-model";
    let api_secret = "sk-acme-ui-e2e-secret-556677";

    let id_input = panel
        .read_with(&cx, |panel, _| panel.provider_id_input())
        .expect("provider id input");
    let display_input = panel
        .read_with(&cx, |panel, _| panel.provider_field_input("displayName"))
        .expect("displayName input");
    let base_url_input = panel
        .read_with(&cx, |panel, _| panel.provider_field_input("baseURL"))
        .expect("baseURL input");
    let secret_input = panel.read_with(&cx, |panel, _| panel.secret_input());

    cx.update(|window, cx| {
        id_input.update(cx, |input, cx| input.set_value(provider_id, window, cx));
        display_input.update(cx, |input, cx| {
            input.set_value("Acme UI Gateway", window, cx);
        });
        // First hit a failing endpoint to verify discovery error surfacing & secret redaction.
        base_url_input.update(cx, |input, cx| {
            input.set_value(format!("http://{stub_addr}/fail"), window, cx);
        });
        secret_input.update(cx, |input, cx| {
            input.set_value(api_secret, window, cx);
        });
        window.render_frame(cx);
        window.click("models-field-api-openai-completions", cx);
        window.render_frame(cx);
        window.click("models-discover-button", cx);
    });

    wait_for(&mut cx, "failing model discovery completes", |cx| {
        panel.read_with(cx, |panel, _| {
            !panel.discovery_loading() && panel.discovery_error().is_some()
        })
    });
    render(&mut cx);
    let err_msg = panel
        .read_with(&cx, |panel, _| panel.discovery_error())
        .expect("discovery error text");
    assert!(
        !err_msg.contains(api_secret),
        "discovery error leaked raw API secret: {err_msg}"
    );
    cx.update(|window, _| {
        assert!(window.try_find("models-discovery-error").is_some());
    });

    // Now point to the valid stub endpoint, discover `bridge-discovered-model`, and apply it.
    cx.update(|window, cx| {
        base_url_input.update(cx, |input, cx| {
            input.set_value(format!("http://{stub_addr}/v1"), window, cx);
        });
        window.render_frame(cx);
        window.click("models-discover-button", cx);
    });
    wait_for(&mut cx, "successful model discovery completes", |cx| {
        panel.read_with(cx, |panel, _| {
            !panel.discovery_loading() && panel.discovery_error().is_none()
        })
    });
    render(&mut cx);
    stub_handle.join().expect("join discovery stub");

    cx.update(|window, cx| {
        window.click(format!("models-discover-chk-{model_id}"), cx);
        window.render_frame(cx);
        window.click("models-discovery-apply", cx);
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });

    wait_for(
        &mut cx,
        "provider creation, credential save, and snapshot reload complete",
        |cx| {
            panel.read_with(cx, |panel, _| {
                !panel.is_saving()
                    && !panel.is_loading()
                    && panel.selected_section() == &NavSection::Provider(provider_id.to_owned())
                    && panel.snapshot().is_some_and(|snap| {
                        snap.providers.iter().any(|p| p.provider == provider_id)
                    })
            })
        },
    );
    render(&mut cx);

    // Saving must wipe and re-mask the secret input draft.
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));
    cx.update(|window, _| {
        assert!(
            window.try_find("models-credential-summary").is_some(),
            "saved credential summary must appear after creating provider with API key"
        );
    });

    // The Host config bridge must hot-refresh the active session's ModelCatalog without reconnecting.
    let expected_route = ModelRoute {
        provider: provider_id.to_owned(),
        model: model_id.to_owned(),
    };
    wait_for(
        &mut cx,
        "active session ModelCatalog hot-refreshes with newly created provider model",
        |cx| {
            view.read_with(cx, |view, _| {
                view.projection
                    .session(&session_key)
                    .is_some_and(|session| {
                        session
                            .models
                            .iter()
                            .any(|model| model.route == expected_route)
                    })
            })
        },
    );
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.projection
                .session(&session_key)
                .expect("session")
                .generation
        }),
        generation_before,
        "hot catalog refresh after creating provider must not reconnect the session"
    );

    // Update `agent-default-model` via the Default Model view and verify hot-refresh.
    cx.update(|window, cx| {
        window.click("models-nav-default-model", cx);
    });
    render(&mut cx);
    cx.update(|window, cx| {
        window.click(
            format!("models-default-choice-{provider_id}-{model_id}"),
            cx,
        );
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    wait_for(&mut cx, "default model save completes", |cx| {
        panel.read_with(cx, |panel, _| !panel.is_saving() && !panel.is_loading())
    });

    let expected_selection = ModelSelection {
        route: expected_route.clone(),
        effort: None,
    };
    wait_for(
        &mut cx,
        "active session default model hot-refreshes without reconnect",
        |cx| {
            view.read_with(cx, |view, _| {
                view.projection
                    .session(&session_key)
                    .is_some_and(|session| {
                        session.initial_selection.as_ref() == Some(&expected_selection)
                    })
            })
        },
    );
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.projection
                .session(&session_key)
                .expect("session")
                .generation
        }),
        generation_before,
        "updating default model must not reconnect the session"
    );

    // Remove the newly added provider via `Unset` and verify hot-refresh drops it cleanly.
    cx.update(|window, cx| {
        window.click(format!("models-nav-provider-{provider_id}"), cx);
    });
    render(&mut cx);
    cx.update(|window, cx| {
        window.click("models-remove-provider", cx);
        window.render_frame(cx);
        window.click("models-remove-confirm", cx);
    });

    wait_for(
        &mut cx,
        "provider removal completes in panel snapshot",
        |cx| {
            panel.read_with(cx, |panel, _| {
                !panel.is_saving()
                    && !panel.is_loading()
                    && panel.snapshot().is_some_and(|snap| {
                        !snap.providers.iter().any(|p| p.provider == provider_id)
                    })
            })
        },
    );
    wait_for(
        &mut cx,
        "active session ModelCatalog drops removed provider without reconnect",
        |cx| {
            view.read_with(cx, |view, _| {
                view.projection
                    .session(&session_key)
                    .is_some_and(|session| {
                        !session
                            .models
                            .iter()
                            .any(|model| model.route == expected_route)
                    })
            })
        },
    );
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.projection
                .session(&session_key)
                .expect("session")
                .generation
        }),
        generation_before,
        "removing provider must not reconnect the session"
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn user_question_real_host_workbench_dock_answer_and_cancel(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("user-question-workbench");
    let question_fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/metis-host/test/user-question-fixture.js");
    let config = model_fixture_config_with_plugins(
        &directory,
        "metis-model-reasoning",
        "metis-shared",
        &[("metis-user-question-fixture", question_fixture)],
    );
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);

    wait_for(&mut cx, "Host models ready", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.models.len() == 2)
        })
    });

    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let input = composer.read_with(&cx, super::composer::Composer::input_state);

    // 1. Trigger a 2-question request from the real local Host and answer via QuestionDock.
    render(&mut cx);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_value("METIS_TEST_USER_QUESTION_ANSWER", window, cx);
        });
    });
    render(&mut cx);
    cx.update(|window, cx| window.click("composer-submit", cx));

    let label_in = |window: &mut gpui_kit::Window, id: &'static str| -> Option<String> {
        let bounds = window.try_find(id)?.bounds();
        test_support::texts(window).into_iter().find_map(|item| {
            let b = item.bounds();
            let inside = b.origin.x >= bounds.origin.x - px(1.)
                && b.origin.y >= bounds.origin.y - px(1.)
                && b.right() <= bounds.right() + px(1.)
                && b.bottom() <= bounds.bottom() + px(1.);
            inside.then(|| item.text().to_owned())
        })
    };

    wait_for(&mut cx, "QuestionDock appears with Deploy 1 / 2", |cx| {
        render(cx);
        cx.update(|window, _| {
            window.try_find("question-dock").is_some()
                && label_in(window, "question-dock-step").as_deref() == Some("1 / 2")
        })
    });

    cx.update(|window, cx| {
        assert_eq!(
            label_in(window, "question-dock-heading").as_deref(),
            Some("Deploy")
        );
        window.click("question-option-0", cx);
    });
    render(&mut cx);
    cx.update(|window, cx| window.click("question-submit", cx));
    render(&mut cx);

    cx.update(|window, cx| {
        assert_eq!(
            label_in(window, "question-dock-step").as_deref(),
            Some("2 / 2")
        );
        assert_eq!(
            label_in(window, "question-dock-heading").as_deref(),
            Some("Checks")
        );
        window.click("question-option-0", cx);
    });
    render(&mut cx);

    let checks_custom = composer
        .read_with(&cx, |composer, _| {
            composer.question_custom_input("q-checks")
        })
        .expect("q-checks custom input");
    cx.update(|window, cx| {
        checks_custom.update(cx, |input, cx| input.set_value("plus smoke", window, cx));
    });
    render(&mut cx);
    cx.update(|window, cx| window.click("question-submit", cx));

    wait_for(
        &mut cx,
        "Host logs exact structured user_question answer and dock clears",
        |cx| {
            render(cx);
            let dock_gone = cx.update(|window, _| window.try_find("question-dock").is_none());
            let host_logged = view.read_with(cx, |view, _| {
                view.host.as_ref().is_some_and(|host| {
                    host.local.runtime().output_snapshot().contains(
                        r#"[metis-test] user_question answered {"answers":[{"id":"q-mode","selected":["Staging"]},{"id":"q-checks","selected":["Unit"],"custom":"plus smoke"}]}"#,
                    )
                })
            });
            dock_gone && host_logged
        },
    );

    // Wait for the cancelled fixture turn to settle back to idle before sending the second trigger.
    wait_for(&mut cx, "first turn settles idle", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.execution != ExecutionState::Running)
        })
    });

    // 2. Trigger a plan-review question and cancel it via QuestionDock -> ASK_CANCELLED.
    render(&mut cx);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_value("METIS_TEST_USER_QUESTION_CANCEL", window, cx);
        });
    });
    render(&mut cx);
    cx.update(|window, cx| window.click("composer-submit", cx));

    wait_for(&mut cx, "Plan Review QuestionDock appears", |cx| {
        render(cx);
        cx.update(|window, _| {
            window.try_find("question-dock").is_some()
                && window
                    .try_find("question-submit")
                    .and_then(|el| el.label().map(str::to_owned))
                    == Some("Approve plan".to_owned())
        })
    });

    cx.update(|window, cx| window.click("question-cancel", cx));

    wait_for(
        &mut cx,
        "Host logs ASK_CANCELLED rejection and dock clears",
        |cx| {
            render(cx);
            let dock_gone = cx.update(|window, _| window.try_find("question-dock").is_none());
            let host_logged = view.read_with(cx, |view, _| {
                view.host.as_ref().is_some_and(|host| {
                    host.local.runtime().output_snapshot().contains(
                        "[metis-test] user_question rejected UserQuestionError:ASK_CANCELLED:",
                    )
                })
            });
            dock_gone && host_logged
        },
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn jobs_rail_real_host_workbench_live_output_stop_and_tool_call_identity(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("jobs-rail-workbench");
    let job_fixture =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/metis-host/test/job-fixture.js");
    let config = model_fixture_config_with_plugins(
        &directory,
        "metis-model-reasoning",
        "metis-shared",
        &[("metis-job-fixture", job_fixture)],
    );
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);

    wait_for(&mut cx, "Host models ready", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.models.len() == 2)
        })
    });

    // `job-fixture.js` calls `agent.model.select({ provider: "metis-job-fixture", model: "controlled" })`,
    // which is not in `model-fixture.js`'s catalog; pick a catalog model via the real Composer menu
    // if needed so `composer-submit` is enabled to send `METIS_TEST_JOB_START`.
    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let input = composer.read_with(&cx, super::composer::Composer::input_state);
    let model_focus = composer.read_with(&cx, super::composer::Composer::menu_focus);
    render(&mut cx);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_value("METIS_TEST_JOB_START", window, cx);
        });
    });
    render(&mut cx);
    let submit_disabled = cx.update(|window, _| window.find("composer-submit").disabled());
    if submit_disabled == Some(true) {
        cx.update(|window, cx| {
            window.focus(&model_focus, cx);
            window.render_frame(cx);
            window.press("enter", cx);
            let mut menu = window.within("popup-menu");
            menu.press("down", cx);
            menu.press("enter", cx);
            window.render_frame(cx);
            let mut submenu = window.within("submenu");
            submenu.click(1usize, cx);
        });
        render(&mut cx);
    }

    // 1. Trigger a real background job linked to `call-job-root` (nested `call-job-sub`).
    cx.update(|window, cx| window.click("composer-submit", cx));

    // Wait for the live running job to appear in Jobs (1) header and on the linked ToolCall card.
    wait_for(
        &mut cx,
        "live running job appears in header and linked ToolCall card",
        |cx| {
            render(cx);
            cx.update(|window, _| {
                window
                    .try_find("jobs-rail-entry")
                    .and_then(|el| el.label().map(str::to_owned))
                    == Some("Jobs (1)".to_owned())
                    && window
                        .try_find("tool-call-inspect-job-call-job-root")
                        .is_some()
                    && window
                        .try_find("tool-call-stop-job-call-job-root")
                        .is_some()
            })
        },
    );

    // Verify single shared ToolCall card identity (no duplicate ToolCall card for `call-job-root` or `call-job-sub`).
    let tool_count = view.read_with(&cx, |view, _| {
        view.current_projection()
            .expect("current session")
            .items
            .iter()
            .filter(|item| matches!(item, TimelineItem::Tool(_)))
            .count()
    });
    assert_eq!(
        tool_count, 1,
        "background job linked via rootCallId must share the single originating ToolCall card"
    );
    cx.update(|window, _| {
        assert!(window.find("tool-call-call-job-root").visible());
        assert!(window.try_find("tool-call-call-job-sub").is_none());
    });

    // 2. Click Inspect output on the ToolCall card -> opens Jobs Rail, expands job, streams real live stdout/stderr/log.
    cx.update(|window, cx| window.click("tool-call-inspect-job-call-job-root", cx));
    let job_id = view
        .read_with(&cx, |view, _| {
            view.jobs_rail
                .as_ref()
                .and_then(|rail| rail.expanded_job.clone())
        })
        .expect("expanded job id");

    let output_id = format!("job-output-{job_id}");
    wait_for(
        &mut cx,
        "real Host streams live stdout, stderr, and log chunks via job/follow",
        |cx| {
            render(cx);
            cx.update(|window, _| {
                let Some(bounds) = window.try_find(output_id.clone()).map(|el| el.bounds()) else {
                    return false;
                };
                let combined = test_support::texts(window)
                    .into_iter()
                    .filter(|item| {
                        let b = item.bounds();
                        b.origin.x >= bounds.origin.x - px(1.)
                            && b.origin.y >= bounds.origin.y - px(1.)
                            && b.right() <= bounds.right() + px(1.)
                            && b.bottom() <= bounds.bottom() + px(1.)
                    })
                    .map(|item| item.text().to_owned())
                    .collect::<Vec<_>>()
                    .join("\n");
                combined.contains("[stdout] stdout-line-1")
                    && combined.contains("[stderr] stderr-line-1")
                    && combined.contains("[log] phase-log-1")
            })
        },
    );

    // Verify bidirectional View tool call button is present and reveals the originating card.
    let reveal_id = format!("job-reveal-tool-{job_id}");
    cx.update(|window, cx| {
        assert!(window.try_find(reveal_id.clone()).is_some());
        window.click(reveal_id.clone(), cx);
    });
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("tool-body-call-job-root").is_some());
    });

    // 3. Stop the live job via the Jobs Rail Stop button -> Stopping -> Killed (with closing-line output).
    let stop_id = format!("job-stop-{job_id}");
    cx.update(|window, cx| window.click(stop_id.clone(), cx));

    let status_id = format!("job-status-{job_id}");
    wait_for(
        &mut cx,
        "real Host kills the job and settles status to Killed with closing output",
        |cx| {
            render(cx);
            cx.update(|window, _| {
                let status_killed = window.try_find(status_id.clone()).is_some_and(|el| {
                    let bounds = el.bounds();
                    test_support::texts(window).into_iter().any(|item| {
                        let b = item.bounds();
                        b.origin.x >= bounds.origin.x - px(1.)
                            && b.origin.y >= bounds.origin.y - px(1.)
                            && b.right() <= bounds.right() + px(1.)
                            && b.bottom() <= bounds.bottom() + px(1.)
                            && item.text() == "Killed"
                    })
                });
                let header_idle = window
                    .try_find("jobs-rail-entry")
                    .and_then(|el| el.label().map(str::to_owned))
                    == Some("Jobs".to_owned());
                let stop_removed = window.try_find(stop_id.clone()).is_none()
                    && window
                        .try_find("tool-call-stop-job-call-job-root")
                        .is_none();
                let has_closing_line = window.try_find(output_id.clone()).is_some_and(|el| {
                    let bounds = el.bounds();
                    test_support::texts(window).into_iter().any(|item| {
                        let b = item.bounds();
                        b.origin.x >= bounds.origin.x - px(1.)
                            && b.origin.y >= bounds.origin.y - px(1.)
                            && b.right() <= bounds.right() + px(1.)
                            && b.bottom() <= bounds.bottom() + px(1.)
                            && item.text().contains("closing-line")
                    })
                });
                status_killed && header_idle && stop_removed && has_closing_line
            })
        },
    );
}

fn write_private_connection_json(home: &Path, value: &serde_json::Value) {
    fs::create_dir_all(home).expect("create Host home");
    let path = home.join(metis::headless::CONNECTION_FILE_NAME);
    fs::write(
        &path,
        serde_json::to_vec(value).expect("serialize connection fixture"),
    )
    .expect("write connection.json");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .expect("chmod 0600 connection.json");
    }
}

fn hold_private_host_lock(state_root: &Path) -> fs::File {
    fs::create_dir_all(state_root).expect("create state root");
    let path = state_root.join(metis::headless::HOST_LOCK_FILE_NAME);
    let mut options = fs::OpenOptions::new();
    options.create(true).read(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let file = options.open(&path).expect("open host.lock");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600))
            .expect("chmod 0600 host.lock");
    }
    file.try_lock().expect("acquire host.lock");
    file
}

fn inject_closed_bridge(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    key: &SessionKey,
    reason: Option<metis::client::ClientError>,
) {
    let (project_title, generation) = view.read_with(cx, |view, _| {
        let session = view.projection.session(key).expect("cached Session");
        (session.project_title.clone(), session.generation)
    });
    cx.update(|window, cx| {
        let (command_sender, _command_receiver) = mpsc::channel(4);
        let (event_sender, event_receiver) = mpsc::channel(4);
        event_sender
            .try_send(TransportEvent::Connected {
                client_id: "scripted-close".to_owned(),
            })
            .expect("queue Connected");
        event_sender
            .try_send(TransportEvent::FollowFrame(json!({
                "type": "snapshot",
                "header": {
                    "version": 4,
                    "id": key.session_id,
                    "createdAt": 0,
                    "cwd": key.worktree.worktree_id,
                    "isSeeded": false,
                },
                "cursor": -1,
                "hasMore": false,
                "records": [],
                "projections": {
                    "asOfSeq": -1,
                    "values": {
                        "title": "Scripted Session",
                        "sessionListMetadata": { "blank": false, "lastPromptAt": null },
                    },
                },
                "assistantStream": { "revision": 0 },
            })))
            .expect("queue snapshot");
        event_sender
            .try_send(TransportEvent::Closed { reason })
            .expect("queue Closed");
        view.update(cx, |view, cx| {
            let bridge = HostSessionBridge::new(
                key.clone(),
                project_title,
                generation,
                command_sender,
                event_receiver,
            );
            view.host
                .as_ref()
                .expect("active Host")
                .sessions
                .borrow_mut()
                .get_mut(key)
                .expect("active Session")
                .replace_bridge_for_test(bridge);
            view.drain_session(key, window, cx);
        });
    });
}

#[gpui_kit::test]
fn rediscover_host_close_rediscovers_host_and_updates_ownership(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("rediscover-ownership");
    let config = cold_start_config(&directory);
    let home = config.local_runtime().expect("local runtime").home.clone();
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "initial online private Host Session", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.connection == ConnectionState::Online)
        })
    });
    render(&mut cx);
    assert_host_access(
        &view,
        &mut cx,
        HostAccessState::Connected(HostMode::Private),
        "Connected · Host mode: private",
    );

    let key = current_key(&view, &cx);
    let (auth_url, initial_revision) = view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().expect("active Host");
        (
            host.local.runtime().auth_url().to_owned(),
            host.local.endpoint_revision(),
        )
    });
    assert_eq!(initial_revision, 0);

    // Simulate connection.json rotating to a service-mode Host while keeping a reachable endpoint.
    let mut published: serde_json::Value = serde_json::from_slice(
        &fs::read(home.join(metis::headless::CONNECTION_FILE_NAME))
            .expect("read published connection.json"),
    )
    .expect("parse published connection.json");
    published["authUrl"] = json!(auth_url);
    published["mode"] = json!("service");
    write_private_connection_json(&home, &published);

    inject_closed_bridge(
        &mut cx,
        &view,
        &key,
        Some(metis::client::ClientError::Transport {
            operation: "authentication",
        }),
    );

    wait_for(
        &mut cx,
        "rediscovery updates HostAccessState to service mode and reconnects Online",
        |cx| {
            view.read_with(cx, |view, _| {
                let host = view.host.as_ref().expect("active Host");
                host.local.endpoint_revision() > initial_revision
                    && view.host_access == Some(HostAccessState::Connected(HostMode::Service))
                    && view.session_recovery_for(&key).is_none()
                    && view.current_projection().is_some_and(|session| {
                        session.key == key && session.connection == ConnectionState::Online
                    })
            })
        },
    );
    render(&mut cx);
    assert_host_access(
        &view,
        &mut cx,
        HostAccessState::Connected(HostMode::Service),
        "Connected · Host mode: service",
    );
    cx.update(|window, _| {
        assert!(window.try_find("session-recovery-banner").is_none());
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn terminal_close_and_incompatible_rediscovery_stop_auto_reconnect_and_survive_session_switch(
    cx: &mut TestAppContext,
) {
    let directory = TestDirectory::new("terminal-recovery");
    let home = directory.path.join("state").join("host");
    let (mut cx, view, first, second) = open_two_online_sessions(cx, &directory);
    let second_gen_before = view.read_with(&cx, |view, _| {
        view.projection
            .session(&second)
            .expect("second Session")
            .generation
    });

    // 1. Terminal close (`session/not-found`) must stop auto-reconnect and expose attribution.
    inject_closed_bridge(
        &mut cx,
        &view,
        &second,
        Some(metis::client::ClientError::Remote {
            code: "session/not-found".to_owned(),
            message: "disposed".to_owned(),
            details: json!({}),
        }),
    );
    render(&mut cx);
    view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().expect("active Host");
        let sessions = host.sessions.borrow();
        let active = sessions.get(&second).expect("second ActiveSession");
        assert!(
            active.reconnect.is_none(),
            "terminal close must not schedule automatic reconnect"
        );
        assert!(
            active
                .recovery
                .as_ref()
                .is_some_and(SessionRecoveryState::is_terminal),
            "expected terminal recovery state, got {:?}",
            active.recovery
        );
    });

    // Advance well past reconnect backoff to verify no auto-reconnect occurs.
    for _ in 0..20 {
        cx.executor().advance_clock(Duration::from_millis(500));
        cx.run_until_parked();
    }
    view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().expect("active Host");
        assert!(host.sessions.borrow()[&second].reconnect.is_none());
        assert_eq!(
            view.projection
                .session(&second)
                .expect("second Session")
                .connection,
            ConnectionState::Offline
        );
        assert_eq!(
            view.projection
                .session(&second)
                .expect("second Session")
                .generation,
            second_gen_before + 1
        );
    });
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("session-recovery-banner").visible());
        assert_eq!(
            window.find("session-recovery-action").label(),
            Some("Reconnect")
        );
        let texts = test_support::texts(window);
        assert!(
            texts
                .iter()
                .any(|t| t.text().contains("Session offline · Reconnect required")),
            "missing terminal status label: {texts:?}"
        );
        assert!(
            texts
                .iter()
                .any(|t| t.text().contains("no longer available")),
            "missing terminal attribution: {texts:?}"
        );
    });

    // 2. Switching to another Session and back must preserve the failure attribution and action.
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(first.clone(), window, cx));
    });
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("session-recovery-banner").is_none());
    });
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(second.clone(), window, cx));
    });
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("session-recovery-banner").visible());
        assert_eq!(
            window.find("session-recovery-action").label(),
            Some("Reconnect")
        );
        let texts = test_support::texts(window);
        assert!(
            texts
                .iter()
                .any(|t| t.text().contains("no longer available")),
            "attribution lost after session switch: {texts:?}"
        );
    });

    // 3. Clicking manual Reconnect initiates rediscovery + fresh follow and recovers Online.
    cx.update(|window, cx| window.click("session-recovery-action", cx));
    wait_for(&mut cx, "manual Reconnect restores second Session", |cx| {
        view.read_with(cx, |view, _| {
            view.session_recovery_for(&second).is_none()
                && view
                    .projection
                    .session(&second)
                    .is_some_and(|session| session.connection == ConnectionState::Online)
        })
    });

    // 4. RediscoverHost encountering UnsupportedHostProtocol stops auto-retry with actionable attribution.
    let valid_connection = fs::read(home.join(metis::headless::CONNECTION_FILE_NAME))
        .expect("backup valid connection.json");
    let mut incompatible: serde_json::Value =
        serde_json::from_slice(&valid_connection).expect("parse connection.json");
    incompatible["mode"] = json!("service");
    incompatible["protocol"] = json!(99);
    write_private_connection_json(&home, &incompatible);

    inject_closed_bridge(
        &mut cx,
        &view,
        &second,
        Some(metis::client::ClientError::Transport {
            operation: "authentication",
        }),
    );
    wait_for(
        &mut cx,
        "incompatible protocol during rediscovery transitions to Terminal",
        |cx| {
            view.read_with(cx, |view, _| {
                let host = view.host.as_ref().expect("active Host");
                let sessions = host.sessions.borrow();
                let active = sessions.get(&second).expect("second ActiveSession");
                active.reconnect.is_none()
                    && active
                        .recovery
                        .as_ref()
                        .is_some_and(SessionRecoveryState::is_terminal)
            })
        },
    );
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("session-recovery-banner").visible());
        assert_eq!(
            window.find("session-recovery-action").label(),
            Some("Reconnect")
        );
        let texts = test_support::texts(window);
        assert!(
            texts
                .iter()
                .any(|t| t.text().contains("incompatible service Host")),
            "missing incompatible Host attribution: {texts:?}"
        );
    });

    // Restore valid connection.json and click Reconnect -> recovers Online.
    let restored: serde_json::Value =
        serde_json::from_slice(&valid_connection).expect("parse backed-up connection.json");
    write_private_connection_json(&home, &restored);
    cx.update(|window, cx| window.click("session-recovery-action", cx));
    wait_for(
        &mut cx,
        "manual Reconnect recovers after incompatible Host is fixed",
        |cx| {
            view.read_with(cx, |view, _| {
                view.session_recovery_for(&second).is_none()
                    && view
                        .projection
                        .session(&second)
                        .is_some_and(|session| session.connection == ConnectionState::Online)
            })
        },
    );
}

#[gpui_kit::test]
fn manual_retry_now_cancels_backoff_and_reconnects_immediately(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("manual-retry-now");
    let (handle, view) = open_cold_start(cx, cold_start_config(&directory));
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "initial online Session", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.connection == ConnectionState::Online)
        })
    });
    let key = current_key(&view, &cx);
    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let draft = composer.read_with(&cx, super::composer::Composer::input_state);
    cx.update(|window, cx| {
        draft.update(cx, |draft, cx| {
            draft.set_value("Keep draft across manual retry", window, cx);
        });
    });

    inject_closed_bridge(&mut cx, &view, &key, None);
    render(&mut cx);
    view.read_with(&cx, |view, _| {
        assert!(matches!(
            view.session_recovery_for(&key),
            Some(SessionRecoveryState::Reconnecting {
                in_flight: false,
                ..
            })
        ));
    });
    cx.update(|window, _| {
        assert!(window.find("session-recovery-banner").visible());
        assert_eq!(
            window.find("session-recovery-action").label(),
            Some("Retry now")
        );
    });

    // Click Retry now immediately without waiting for the 250ms backoff timer.
    cx.update(|window, cx| window.click("session-recovery-action", cx));
    wait_for(&mut cx, "manual Retry now restores Online Session", |cx| {
        view.read_with(cx, |view, _| {
            view.session_recovery_for(&key).is_none()
                && view.current_projection().is_some_and(|session| {
                    session.key == key && session.connection == ConnectionState::Online
                })
        })
    });
    assert_eq!(
        draft.read_with(&cx, |draft, _| draft.value()),
        "Keep draft across manual retry"
    );
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("session-recovery-banner").is_none());
    });
}

#[gpui_kit::test]
fn cold_start_failure_exposes_retry_and_recovers_on_manual_retry(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("cold-start-manual-retry");
    let config = cold_start_config(&directory);
    let home = config.local_runtime().expect("local runtime").home.clone();
    let state_root = home.parent().expect("state root").to_owned();

    // Stage an incompatible service Host lock + connection.json so initial cold start fails immediately.
    let lock = hold_private_host_lock(&state_root);
    write_private_connection_json(
        &home,
        &json!({
            "webUrl": "http://127.0.0.1:1234/",
            "authUrl": "http://127.0.0.1:1234/connect?token=bad",
            "controlAddress": "127.0.0.1:12345",
            "protocol": 99,
            "version": env!("CARGO_PKG_VERSION"),
            "pid": 4242,
            "instance": 1,
            "mode": "service",
            "startedAt": 1234,
        }),
    );

    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "cold-start incompatible protocol failure", |cx| {
        view.read_with(cx, |view, _| {
            view.host_access == Some(HostAccessState::Offline(None))
                && view.startup_recovery.is_some()
        })
    });
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("startup-recovery-status").visible());
        assert_eq!(
            window.find("startup-recovery-action").label(),
            Some("Reconnect")
        );
        let texts = test_support::texts(window);
        assert!(
            texts
                .iter()
                .any(|t| t.text().contains("incompatible service Host")),
            "missing cold-start attribution: {texts:?}"
        );
    });

    // Clear the incompatible Host so manual Retry can start a healthy private Host.
    drop(lock);
    let _ = fs::remove_file(home.join(metis::headless::CONNECTION_FILE_NAME));

    cx.update(|window, cx| window.click("startup-recovery-action", cx));
    wait_for(
        &mut cx,
        "manual cold-start retry boots Host and loads initial Session",
        |cx| {
            view.read_with(cx, |view, _| {
                view.host_access == Some(HostAccessState::Connected(HostMode::Private))
                    && view.startup_recovery.is_none()
                    && view
                        .current_projection()
                        .is_some_and(|session| session.connection == ConnectionState::Online)
            })
        },
    );
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("startup-recovery-action").is_none());
    });
}

#[gpui_kit::test]
fn initial_session_snapshot_failure_exposes_retry_and_recovers_on_manual_retry(
    cx: &mut TestAppContext,
) {
    let directory = TestDirectory::new("initial-session-retry");
    let (handle, view) = open_cold_start(cx, cold_start_config(&directory));
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "real Host attached", |cx| {
        view.read_with(cx, |view, _| view.current_projection().is_some())
    });
    let (key, project_title) = view.read_with(&cx, |view, _| {
        let session = view.current_projection().expect("initial Session");
        (session.key.clone(), session.project_title.clone())
    });

    // Simulate the initial Session closing before its first snapshot lands.
    cx.update(|window, cx| {
        let (command_sender, _command_receiver) = mpsc::channel(4);
        let (event_sender, event_receiver) = mpsc::channel(4);
        event_sender
            .try_send(TransportEvent::Closed {
                reason: Some(metis::client::ClientError::ConnectionClosed),
            })
            .expect("queue initial close");
        view.update(cx, |view, cx| {
            view.replace_projection(WorkbenchProjection::default(), None, window, cx);
            let bridge = HostSessionBridge::new(
                key.clone(),
                project_title,
                0,
                command_sender,
                event_receiver,
            );
            view.host
                .as_ref()
                .expect("active Host")
                .sessions
                .borrow_mut()
                .get_mut(&key)
                .expect("active Session")
                .replace_bridge_for_test(bridge);
            view.drain_session(&key, window, cx);
        });
    });

    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("startup-recovery-status").visible());
        assert_eq!(
            window.find("startup-recovery-action").label(),
            Some("Retry")
        );
        let texts = test_support::texts(window);
        assert!(
            texts
                .iter()
                .any(|t| t.text().contains("Local Host Session failed")),
            "missing initial-session failure attribution: {texts:?}"
        );
    });

    cx.update(|window, cx| window.click("startup-recovery-action", cx));
    wait_for(
        &mut cx,
        "manual Retry reloads the initial Session snapshot",
        |cx| {
            view.read_with(cx, |view, _| {
                view.startup_recovery.is_none()
                    && view.current_projection().is_some_and(|session| {
                        session.key == key && session.connection == ConnectionState::Online
                    })
            })
        },
    );
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("startup-recovery-action").is_none());
    });
}

fn install_tail_snapshot_bridge_for_test(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    key: &SessionKey,
    project_title: String,
    generation: u64,
    full_cursor: i64,
    tail_records: &[serde_json::Value],
) -> mpsc::Sender<TransportEvent> {
    let (command_sender, _command_receiver) = mpsc::channel(4);
    let (event_sender, event_receiver) = mpsc::channel(4);
    event_sender
        .try_send(TransportEvent::Connected {
            client_id: "tail-window".to_owned(),
        })
        .expect("queue Connected");
    event_sender
        .try_send(TransportEvent::FollowFrame(json!({
            "type": "snapshot",
            "header": {
                "version": 4,
                "id": key.session_id,
                "createdAt": 0,
                "cwd": key.worktree.worktree_id,
                "isSeeded": false,
            },
            "cursor": full_cursor,
            "hasMore": true,
            "records": tail_records,
            "projections": {
                "asOfSeq": full_cursor,
                "values": {
                    "title": "Paginated Session",
                    "sessionListMetadata": { "blank": false, "lastPromptAt": null },
                },
            },
            "assistantStream": { "revision": 0 },
        })))
        .expect("queue tail snapshot");
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            let bridge = HostSessionBridge::new(
                key.clone(),
                project_title,
                generation,
                command_sender,
                event_receiver,
            );
            view.host
                .as_ref()
                .expect("active Host")
                .sessions
                .borrow_mut()
                .get_mut(key)
                .expect("active Session")
                .replace_bridge_for_test(bridge);
            view.drain_session(key, window, cx);
        });
    });
    event_sender
}

fn read_full_session_page_records(
    cx: &VisualTestContext,
    view: &Entity<Workbench>,
    key: &SessionKey,
) -> (String, u64, i64, Vec<serde_json::Value>, Vec<String>) {
    let (project_title, generation, full_cursor, full_page_rx) = view.read_with(cx, |view, _| {
        let session = view.projection.session(key).expect("active projection");
        let host = view.host.as_ref().expect("active host");
        let sessions = host.sessions.borrow();
        let active = sessions.get(key).expect("active session");
        let seq_cursor = active.bridge.cursor().expect("durable cursor");
        let rx = active
            .transport
            .request_page(seq_cursor, None)
            .expect("read full page from real host");
        (
            session.project_title.clone(),
            session.generation,
            seq_cursor,
            rx,
        )
    });
    let full_page = full_page_rx
        .blocking_recv()
        .expect("page reply")
        .expect("real host page succeeds");
    let records = full_page["records"]
        .as_array()
        .expect("page records")
        .clone();
    assert!(records.len() >= 4, "expected at least 4 durable records");
    let full_item_ids = view.read_with(cx, |view, _| {
        view.current_projection()
            .expect("full projection")
            .items
            .iter()
            .map(TimelineItem::stable_id)
            .collect()
    });
    (
        project_title,
        generation,
        full_cursor,
        records,
        full_item_ids,
    )
}

#[gpui_kit::test]
fn load_older_history_real_host_prepends_older_page_and_deduplicates_concurrent_requests(
    cx: &mut TestAppContext,
) {
    let directory = TestDirectory::new("load-older-history");
    let config = model_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "the Host model catalog", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| !session.models.is_empty())
        })
    });

    // Run two real durable turns so the Host journal holds multiple distinct turns/items.
    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let input = composer.read_with(&cx, super::composer::Composer::input_state);
    for (prompt, expected_items) in [("first older turn", 2usize), ("second tail turn", 4usize)] {
        cx.update(|window, cx| {
            input.update(cx, |input, cx| input.set_value(prompt, window, cx));
        });
        render(&mut cx);
        cx.update(|window, cx| window.click("composer-submit", cx));
        wait_for(&mut cx, prompt, |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection().is_some_and(|session| {
                    session.execution == ExecutionState::Succeeded
                        && session.items.len() >= expected_items
                })
            })
        });
    }

    let key = current_key(&view, &cx);
    let (project_title, generation, full_cursor, records, full_item_ids) =
        read_full_session_page_records(&cx, &view, &key);
    let split = records.len() / 2;

    // Replace the bridge with a tail-only snapshot (`hasMore: true`) backed by the
    // real SessionTransport so `load_older_history` fetches the real older half.
    // Keep `_event_sender` alive for the duration of the test so `bridge.poll()`
    // does not observe `TryRecvError::Disconnected` as a transport close.
    let _event_sender = install_tail_snapshot_bridge_for_test(
        &mut cx,
        &view,
        &key,
        project_title,
        generation,
        full_cursor,
        &records[split..],
    );

    let tail_count = view.read_with(&cx, |view, _| {
        assert_eq!(
            view.history_pagination_for(&key),
            HistoryPaginationView {
                can_load_older: true,
                loading_older: false,
                reached_visible_limit: false,
                older_error: None,
            }
        );
        view.current_projection()
            .expect("tail projection")
            .items
            .len()
    });
    assert!(tail_count < full_item_ids.len());

    // Trigger async load_older_history and verify concurrent trigger deduplicates (STA-03).
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            assert!(
                view.load_older_history(&key, window, cx),
                "first load_older_history starts request"
            );
            assert!(
                view.history_pagination_for(&key).loading_older,
                "in-flight load_older_history marks loading_older immediately"
            );
            assert!(
                !view.load_older_history(&key, window, cx),
                "concurrent duplicate load_older_history must be ignored"
            );
        });
    });

    // Wait for the real Host `session/page` reply to prepend all older items.
    wait_for(
        &mut cx,
        "older durable history page prepended from real Host",
        |cx| {
            view.read_with(cx, |view, _| {
                let pagination = view.history_pagination_for(&key);
                !pagination.loading_older
                    && !pagination.can_load_older
                    && view
                        .current_projection()
                        .is_some_and(|session| session.items.len() == full_item_ids.len())
            })
        },
    );
    let restored_ids: Vec<String> = view.read_with(&cx, |view, _| {
        assert_eq!(
            view.history_pagination_for(&key),
            HistoryPaginationView::default()
        );
        view.current_projection()
            .expect("restored projection")
            .items
            .iter()
            .map(TimelineItem::stable_id)
            .collect()
    });
    assert_eq!(restored_ids, full_item_ids);
}

fn find_catalog_entry(
    view: &Workbench,
    session_id: &str,
) -> Option<super::session_catalog::CatalogSessionEntry> {
    view.visible_catalog_groups()
        .into_iter()
        .flat_map(|group| group.sessions.into_iter())
        .find(|entry| entry.session_id == session_id)
}

fn send_single_fixture_turn(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    prompt: &str,
    min_items: usize,
) {
    let composer = view.read_with(cx, |view, _| view.composer.clone().expect("Composer"));
    let input = composer.read_with(cx, super::composer::Composer::input_state);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| input.set_value(prompt, window, cx));
    });
    render(cx);
    cx.update(|window, cx| window.click("composer-submit", cx));
    wait_for(cx, prompt, |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection().is_some_and(|session| {
                session.execution == ExecutionState::Succeeded && session.items.len() >= min_items
            })
        })
    });
}

#[gpui_kit::test]
fn catalog_real_host_streams_list_workspace_control_and_dual_layer_search(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("catalog-streams-search");
    let config = model_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "initial session and Host model catalog", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| !session.models.is_empty())
        })
    });

    let (workspace_id, initial_session_id, client) = view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().expect("active Host");
        (
            host.local
                .project()
                .expect("initial project")
                .project_id
                .clone(),
            host.local.session_id().expect("initial session").to_owned(),
            host.client(),
        )
    });

    // Wait for `session/list` + `workspace/follow` background streams to populate the catalog.
    wait_for(&mut cx, "workspace/follow baseline in catalog", |cx| {
        view.read_with(cx, |view, _| {
            view.visible_catalog_groups().iter().any(|group| {
                group.workspace_id.as_deref() == Some(workspace_id.as_str())
                    && group
                        .sessions
                        .iter()
                        .any(|entry| entry.session_id == initial_session_id && entry.is_attached)
            })
        })
    });

    // Run one turn with a distinctive phrase so full-text `session/search` can match it.
    send_single_fixture_turn(&mut cx, &view, "orchid-nebula-catalog-marker", 2);

    // Rename on the real Host and assert `session/control` propagates the live title.
    client
        .rename_session(&initial_session_id, "Catalog Live Title")
        .expect("real host rename_session");
    wait_for(&mut cx, "session/control live title update", |cx| {
        view.read_with(cx, |view, _| {
            find_catalog_entry(view, &initial_session_id)
                .is_some_and(|entry| entry.title == "Catalog Live Title")
        })
    });

    // Query full-text content that is NOT in the title and wait for the `session/search` overlay.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_catalog_query("orchid-nebula-catalog-marker".to_owned(), cx);
        });
    });
    wait_for(&mut cx, "session/search full-text overlay hit", |cx| {
        cx.executor().advance_clock(Duration::from_millis(150));
        view.read_with(cx, |view, _| {
            let overlay = view.catalog_search_overlay();
            !overlay.loading
                && overlay.error.is_none()
                && overlay.hits.contains_key(&initial_session_id)
        })
    });
    view.read_with(&cx, |view, _| {
        let entry =
            find_catalog_entry(view, &initial_session_id).expect("search hit visible in catalog");
        assert!(
            entry.search_snippet.is_some(),
            "full-text overlay hit should carry a snippet"
        );
    });

    // Clearing the query resets both filter and overlay immediately.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_catalog_query(String::new(), cx);
        });
    });
    view.read_with(&cx, |view, _| {
        assert_eq!(view.catalog_filter().query, "");
        assert!(view.catalog_search_overlay().hits.is_empty());
        assert!(!view.catalog_search_overlay().loading);
    });
}

fn attach_cold_sessions_to_cap(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    workspace_id: &str,
    cold_ids: &[String],
) {
    for cold_id in cold_ids {
        let target = cold_id.clone();
        let ws = workspace_id.to_owned();
        cx.update(|_, cx| {
            view.update(cx, |view, cx| {
                view.open_or_attach_catalog_session(target, Some(ws), cx);
            });
        });
        wait_for(cx, "cold session attached and selected", |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection()
                    .is_some_and(|session| session.key.session_id == *cold_id)
            })
        });
    }
    view.read_with(cx, |view, _| {
        let attached = view
            .host
            .as_ref()
            .expect("active Host")
            .sessions
            .borrow()
            .len();
        assert_eq!(
            attached,
            super::session_catalog::DEFAULT_MAX_ACTIVE_SESSIONS
        );
    });
}

fn assert_lru_cap_blocks_when_all_protected(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    workspace_id: &str,
    overflow_id: &str,
) {
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            for session in &mut view.projection.sessions {
                session.execution = ExecutionState::Running;
            }
            view.open_or_attach_catalog_session(
                overflow_id.to_owned(),
                Some(workspace_id.to_owned()),
                cx,
            );
        });
    });
    view.read_with(cx, |view, _| {
        assert_eq!(
            view.host
                .as_ref()
                .expect("active Host")
                .sessions
                .borrow()
                .len(),
            super::session_catalog::DEFAULT_MAX_ACTIVE_SESSIONS
        );
        let notice = view
            .catalog_notice()
            .expect("cap notice when all 16 protected");
        assert!(
            notice.contains("16"),
            "cap notice should mention the 16-session limit, got: {notice}"
        );
        assert!(
            find_catalog_entry(view, overflow_id).is_some_and(|entry| !entry.is_attached),
            "17th session must remain cold when all 16 are protected"
        );
    });
}

#[gpui_kit::test]
fn catalog_real_host_cold_attach_and_lru_eviction_protects_active_and_selected_sessions(
    cx: &mut TestAppContext,
) {
    let directory = TestDirectory::new("catalog-cold-attach-lru");
    let config = model_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "initial session and Host model catalog", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| !session.models.is_empty())
        })
    });

    let (workspace_id, initial_session_id, client) = view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().expect("active Host");
        (
            host.local
                .project()
                .expect("initial project")
                .project_id
                .clone(),
            host.local.session_id().expect("initial session").to_owned(),
            host.client(),
        )
    });

    // Finish one turn so we can fork distinct durable historical sessions directly on Host.
    send_single_fixture_turn(&mut cx, &view, "seed session for cold attach", 2);

    // Create 16 additional cold sessions directly on the real Host (total 17 sessions in workspace).
    let mut cold_ids = Vec::with_capacity(16);
    for _ in 0..16 {
        let forked = client
            .fork_session(&initial_session_id, None, None)
            .expect("real host fork_session");
        cold_ids.push(forked.session_id);
    }

    // Wait for workspace/follow to announce all 16 cold sessions as unattached.
    wait_for(&mut cx, "cold sessions visible in SessionCatalog", |cx| {
        view.read_with(cx, |view, _| {
            cold_ids
                .iter()
                .all(|id| find_catalog_entry(view, id).is_some_and(|entry| !entry.is_attached))
        })
    });

    // Attach the first 15 cold sessions on demand so active_sessions reaches the 16-session cap.
    attach_cold_sessions_to_cap(&mut cx, &view, &workspace_id, &cold_ids[..15]);

    // Case A: When all 16 attached sessions are protected (running/selected), opening the 17th
    // cold session refuses eviction and surfaces an actionable cap notice.
    let overflow_id = cold_ids[15].clone();
    assert_lru_cap_blocks_when_all_protected(&mut cx, &view, &workspace_id, &overflow_id);

    // Case B: Keep `initial_session_id` (oldest LRU) protected as Running, make `cold_ids[0]`
    // (second oldest) idle/unprotected, and open the 17th session: `cold_ids[0]` must be evicted
    // (returning to cold in SessionCatalog) while `initial_session_id` stays attached.
    let expected_victim = cold_ids[0].clone();
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            for session in &mut view.projection.sessions {
                session.execution = if session.key.session_id == initial_session_id {
                    ExecutionState::Running
                } else {
                    ExecutionState::Succeeded
                };
            }
            view.open_or_attach_catalog_session(
                overflow_id.clone(),
                Some(workspace_id.clone()),
                cx,
            );
        });
    });
    wait_for(
        &mut cx,
        "17th cold session attached after LRU eviction",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection()
                    .is_some_and(|session| session.key.session_id == overflow_id)
            })
        },
    );
    view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().expect("active Host");
        assert_eq!(
            host.sessions.borrow().len(),
            super::session_catalog::DEFAULT_MAX_ACTIVE_SESSIONS
        );
        assert!(
            find_catalog_entry(view, &initial_session_id).is_some_and(|entry| entry.is_attached),
            "protected oldest running session must NOT be evicted"
        );
        assert!(
            find_catalog_entry(view, &expected_victim).is_some_and(|entry| !entry.is_attached),
            "oldest unprotected LRU session must be evicted back to cold in SessionCatalog"
        );
        assert!(
            find_catalog_entry(view, &overflow_id).is_some_and(|entry| entry.is_attached),
            "newly opened 17th session must now be attached"
        );
    });
}

fn assert_catalog_pin_and_archive_roundtrip(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    workspace_id: &str,
    session_id: &str,
) {
    // 1. Pin and Unpin with real Host fact receipts.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.toggle_pin_catalog_session(session_id.to_owned(), cx);
        });
    });
    wait_for(cx, "pinned Host fact receipt", |cx| {
        view.read_with(cx, |view, _| {
            view.catalog_notice() == Some("Pinned session.")
                && find_catalog_entry(view, session_id).is_some_and(|entry| entry.pinned)
        })
    });

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.toggle_pin_catalog_session(session_id.to_owned(), cx);
        });
    });
    wait_for(cx, "unpinned Host fact receipt", |cx| {
        view.read_with(cx, |view, _| {
            view.catalog_notice() == Some("Unpinned session.")
                && find_catalog_entry(view, session_id).is_some_and(|entry| !entry.pinned)
        })
    });

    // 2. Archive, reveal via archived toggle, and Unarchive with real Host fact receipts.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.archive_catalog_session(session_id.to_owned(), false, cx);
        });
    });
    wait_for(cx, "archived Host fact receipt", |cx| {
        view.read_with(cx, |view, _| {
            view.catalog_notice() == Some("Archived session.")
                && find_catalog_entry(view, session_id).is_none()
                && view.visible_catalog_groups().iter().any(|group| {
                    group.workspace_id.as_deref() == Some(workspace_id) && group.archived_count >= 1
                })
        })
    });

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.toggle_catalog_archived(cx);
        });
    });
    view.read_with(cx, |view, _| {
        assert!(view.catalog_filter().include_archived);
        assert!(find_catalog_entry(view, session_id).is_some_and(|entry| entry.archived));
    });

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.unarchive_catalog_session(session_id.to_owned(), cx);
        });
    });
    wait_for(cx, "restored Host fact receipt", |cx| {
        view.read_with(cx, |view, _| {
            view.catalog_notice() == Some("Restored session.")
                && find_catalog_entry(view, session_id).is_some_and(|entry| !entry.archived)
        })
    });
}

#[gpui_kit::test]
fn catalog_real_host_archive_unarchive_pin_and_fork_emit_fact_receipts(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("catalog-rpc-receipts");
    let config = model_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "initial session and Host model catalog", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| !session.models.is_empty())
        })
    });

    let (workspace_id, session_id) = view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().expect("active Host");
        (
            host.local
                .project()
                .expect("initial project")
                .project_id
                .clone(),
            host.local.session_id().expect("initial session").to_owned(),
        )
    });
    wait_for(&mut cx, "initial session visible in catalog", |cx| {
        view.read_with(cx, |view, _| {
            find_catalog_entry(view, &session_id).is_some()
        })
    });

    // Run one turn so `session/fork` has a completed-turn prefix to fork from.
    send_single_fixture_turn(&mut cx, &view, "durable turn before fork", 2);
    assert_catalog_pin_and_archive_roundtrip(&mut cx, &view, &workspace_id, &session_id);

    // 3. Fork with real Host fact receipt, catalog update, and auto-attach/selection.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.fork_catalog_session(session_id.clone(), None, cx);
        });
    });
    wait_for(&mut cx, "forked Host fact receipt and selection", |cx| {
        view.read_with(cx, |view, _| {
            view.catalog_notice() == Some("Forked session.")
                && view
                    .current_projection()
                    .is_some_and(|session| session.key.session_id != session_id)
                && view.visible_catalog_groups().iter().any(|group| {
                    group.sessions.iter().any(|entry| {
                        entry.session_id != session_id
                            && entry.parent_session_id.as_deref() == Some(session_id.as_str())
                            && entry.is_attached
                    })
                })
        })
    });

    // 4. Create a new session in the workspace and confirm Host fact receipt + attachment.
    let forked_id = current_key(&view, &cx).session_id;
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.create_workspace_session(workspace_id.clone(), cx);
        });
    });
    wait_for(&mut cx, "created workspace session fact receipt", |cx| {
        view.read_with(cx, |view, _| {
            view.catalog_notice() == Some("Created session.")
                && view.current_projection().is_some_and(|session| {
                    session.key.session_id != session_id && session.key.session_id != forked_id
                })
        })
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // End-to-end real Host test for sidebar catalog UI controls and timeline checkpoint fork.
fn catalog_ui_real_host_sidebar_actions_and_timeline_checkpoint_fork(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("catalog-ui-e2e");
    let config = model_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "initial session and Host model catalog", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| !session.models.is_empty())
        })
    });

    let (workspace_id, session_id) = view.read_with(&cx, |view, _| {
        let host = view.host.as_ref().expect("active Host");
        (
            host.local
                .project()
                .expect("initial project")
                .project_id
                .clone(),
            host.local.session_id().expect("initial session").to_owned(),
        )
    });
    wait_for(&mut cx, "workspace baseline visible in sidebar", |cx| {
        view.read_with(cx, |view, _| {
            view.visible_catalog_groups().iter().any(|group| {
                group.workspace_id.as_deref() == Some(workspace_id.as_str())
                    && group
                        .sessions
                        .iter()
                        .any(|entry| entry.session_id == session_id)
            })
        })
    });

    // Complete Turn 1 so Host emits a durable `turn/end` checkpoint and Timeline renders "Fork from here".
    send_single_fixture_turn(&mut cx, &view, "checkpoint-fork-ui-marker", 2);
    render(&mut cx);

    cx.update(|window, cx| {
        assert_eq!(
            window.find("turn-checkpoint-fork-1").label(),
            Some("Fork from here")
        );
        window.click("turn-checkpoint-fork-1", cx);
    });
    wait_for(
        &mut cx,
        "timeline checkpoint fork switches to forked session",
        |cx| {
            view.read_with(cx, |view, _| {
                view.catalog_notice() == Some("Forked session.")
                    && view
                        .current_projection()
                        .is_some_and(|session| session.key.session_id != session_id)
            })
        },
    );
    render(&mut cx);
    cx.update(|window, cx| {
        assert!(window.find("session-catalog-notice").visible());
        window.click("session-catalog-notice-dismiss", cx);
    });
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("session-catalog-notice").is_none());
    });

    // Search via sidebar input and confirm real Host `session/search` snippet renders.
    let search_input = view.read_with(&cx, |view, cx| view.navigation.read(cx).search_input(cx));
    cx.update(|window, cx| {
        search_input.update(cx, |input, cx| {
            input.set_value("checkpoint-fork-ui-marker", window, cx);
        });
    });
    wait_for(&mut cx, "real Host search overlay snippet", |cx| {
        cx.executor().advance_clock(Duration::from_millis(150));
        view.read_with(cx, |view, _| {
            let overlay = view.catalog_search_overlay();
            !overlay.loading && overlay.error.is_none() && overlay.hits.contains_key(&session_id)
        })
    });
    render(&mut cx);
    cx.update(|window, cx| {
        assert!(
            window
                .find(format!("session-snippet-{session_id}"))
                .visible()
        );
        window.click("session-search-clear", cx);
    });
    render(&mut cx);

    // Exercise sidebar Pin and workspace New session buttons against the real Host.
    let active_id = current_key(&view, &cx).session_id;
    cx.update(|window, cx| {
        window.click(format!("session-action-pin-{active_id}"), cx);
    });
    wait_for(&mut cx, "sidebar pin button updates Host state", |cx| {
        view.read_with(cx, |view, _| {
            view.catalog_notice() == Some("Pinned session.")
                && find_catalog_entry(view, &active_id).is_some_and(|entry| entry.pinned)
        })
    });

    cx.update(|window, cx| {
        window.click(format!("workspace-new-session-{workspace_id}"), cx);
    });
    wait_for(
        &mut cx,
        "workspace New session button creates and opens session",
        |cx| {
            view.read_with(cx, |view, _| {
                view.catalog_notice() == Some("Created session.")
                    && view
                        .current_projection()
                        .is_some_and(|session| session.key.session_id != active_id)
            })
        },
    );
}

#[gpui_kit::test]
fn catalog_worker_rediscovers_host_with_zero_attached_sessions_and_refreshes_access(
    cx: &mut TestAppContext,
) {
    let directory = TestDirectory::new("catalog-rediscover-zero-sessions");
    let config = cold_start_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "initial session and catalog baseline", |cx| {
        view.read_with(cx, |view, _| {
            view.host.as_ref().is_some_and(|host| {
                let session_id = host.local.session_id().expect("initial session");
                find_catalog_entry(view, session_id).is_some()
            })
        })
    });

    let (workspace_id, initial_revision, watchdog, host_process, client) =
        view.read_with(&cx, |view, _| {
            let host = view.host.as_ref().expect("active Host");
            let runtime = host.local.runtime();
            (
                host.local
                    .project()
                    .expect("initial project")
                    .project_id
                    .clone(),
                host.local.endpoint_revision(),
                runtime.id(),
                runtime.host_process_id().expect("running Node Host PID"),
                host.client(),
            )
        });
    assert_eq!(initial_revision, 0);

    // Detach every active session so only CatalogWorker can observe the Host failure
    // and trigger rediscovery.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            let host = view.host.as_ref().expect("active Host");
            host.sessions.borrow_mut().clear();
            view.host_access = Some(HostAccessState::Offline(Some(HostMode::Private)));
            cx.notify();
        });
    });

    for pid in [host_process, watchdog] {
        force_kill_process(pid);
    }

    wait_for(
        &mut cx,
        "CatalogWorker rediscovers restarted Host and refreshes HostAccessState",
        |cx| {
            view.read_with(cx, |view, _| {
                let host = view.host.as_ref().expect("active Host");
                host.sessions.borrow().is_empty()
                    && host.local.endpoint_revision() > initial_revision
                    && view.host_access == Some(HostAccessState::Connected(HostMode::Private))
            })
        },
    );

    let created_id = client
        .create_session(&workspace_id)
        .expect("create session on rediscovered Host");
    wait_for(
        &mut cx,
        "CatalogWorker streams new session from rediscovered Host",
        |cx| {
            view.read_with(cx, |view, _| {
                find_catalog_entry(view, &created_id).is_some()
            })
        },
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // End-to-end real Host test covering catalog load, switching, projection sync, rejection, and refresh.
fn permission_presets_real_host_loads_catalog_switches_preset_and_syncs_projection(
    cx: &mut TestAppContext,
) {
    use metis::client::PERMISSION_PRESET_CUSTOM;

    use super::{EffectResult, local_host::PermissionCatalogState};

    let directory = TestDirectory::new("permission-presets-workbench");
    let config = model_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);

    // 1. Host-level permission catalog loads asynchronously into `Ready`.
    wait_for(
        &mut cx,
        "Host permissionPresets/catalog ready and session permissions projected",
        |cx| {
            view.read_with(cx, |view, _| {
                let catalog_ready = matches!(
                    view.permission_catalog_state(),
                    PermissionCatalogState::Ready(_)
                );
                let session_ready = view.current_projection().is_some_and(|session| {
                    session.connection == ConnectionState::Online
                        && view
                            .session_permission_state(&session.key)
                            .selection
                            .is_some()
                });
                catalog_ready && session_ready
            })
        },
    );

    let key = current_key(&view, &cx);
    let catalog = view.read_with(&cx, |view, _| match view.permission_catalog_state() {
        PermissionCatalogState::Ready(catalog) => catalog,
        other => panic!("expected Ready permission catalog, got {other:?}"),
    });
    assert!(catalog.is_selectable("read-only"));
    assert!(catalog.is_selectable("workspace-write"));
    assert!(catalog.is_selectable("danger-full-access"));
    assert!(!catalog.is_selectable(PERMISSION_PRESET_CUSTOM));
    view.read_with(&cx, |view, _| {
        let projected = view
            .active_session_projection()
            .expect("active session projection")
            .permission;
        assert!(projected.is_visible());
        assert!(matches!(
            projected.catalog,
            PermissionCatalogState::Ready(_)
        ));
        assert!(projected.current_value().is_some());
    });

    // 2. Switch permission preset via Workbench -> ActiveHost -> HostSessionBridge and wait for projection sync.
    for target in ["read-only", "workspace-write"] {
        let recorded = cx.update(|_, cx| {
            view.update(cx, |view, cx| {
                view.set_session_permission_preset(&key, target.to_owned(), cx)
            })
        });
        assert_eq!(recorded, EffectResult::Recorded);
        wait_for(
            &mut cx,
            "permissions projection matches switched preset",
            |cx| {
                view.read_with(cx, |view, _| {
                    let state = view.session_permission_state(&key);
                    let projected = view
                        .active_session_projection()
                        .map(|session| session.permission);
                    state
                        .selection
                        .as_ref()
                        .is_some_and(|sel| sel.current_value == target)
                        && state.pending_preset.is_none()
                        && state.last_error.is_none()
                        && projected.is_some_and(|permission| {
                            permission.current_value() == Some(target)
                                && permission.pending_preset.is_none()
                                && permission.last_error.is_none()
                        })
                })
            },
        );
    }

    // 3. Reserved `custom` is rejected synchronously without mutating state.
    let custom_result = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_session_permission_preset(&key, PERMISSION_PRESET_CUSTOM.to_owned(), cx)
        })
    });
    assert_eq!(custom_result, EffectResult::Unavailable);

    // 4. Unknown valid-syntax preset is rejected by the Host and surfaces bounded error without mutating selection.
    let unknown_result = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_session_permission_preset(&key, "nonexistent-preset".to_owned(), cx)
        })
    });
    assert_eq!(unknown_result, EffectResult::Recorded);
    wait_for(
        &mut cx,
        "unknown permission preset error surfaces without mutating active selection",
        |cx| {
            view.read_with(cx, |view, _| {
                let state = view.session_permission_state(&key);
                state.pending_preset.is_none()
                    && state.last_error.is_some()
                    && state
                        .selection
                        .as_ref()
                        .is_some_and(|sel| sel.current_value == "workspace-write")
            })
        },
    );

    // 5. Explicit catalog refresh keeps `Ready` state healthy on the active Host.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.refresh_permission_catalog(cx);
        });
    });
    wait_for(&mut cx, "permission catalog refresh settles Ready", |cx| {
        view.read_with(cx, |view, _| {
            matches!(
                view.permission_catalog_state(),
                PermissionCatalogState::Ready(ref refreshed)
                    if refreshed.is_selectable("workspace-write")
            )
        })
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn standalone_approval_real_host_workbench_dock_allow_and_reject(cx: &mut TestAppContext) {
    use super::StandaloneApprovalState;

    let directory = TestDirectory::new("standalone-approval-workbench");
    let approval_fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/metis-host/test/approval-fixture.js");
    let config = model_fixture_config_with_plugins(
        &directory,
        "metis-model-reasoning",
        "metis-shared",
        &[("metis-approval-fixture", approval_fixture)],
    );
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);

    wait_for(&mut cx, "Host models ready for standalone approval", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.models.len() == 2)
        })
    });

    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let input = composer.read_with(&cx, super::composer::Composer::input_state);

    for (turn_index, (prompt, button_prefix)) in [
        (
            "METIS_TEST_APPROVAL allow-once-check",
            "approval-allow-standalone-",
        ),
        (
            "METIS_TEST_APPROVAL reject-check",
            "approval-reject-standalone-",
        ),
    ]
    .into_iter()
    .enumerate()
    {
        render(&mut cx);
        cx.update(|window, cx| {
            input.update(cx, |input, cx| input.set_value(prompt, window, cx));
        });
        render(&mut cx);
        cx.update(|window, cx| window.click("composer-submit", cx));

        // 1. Wait for the live callId-less approval to project into ApprovalDock without
        //    fabricating a ToolCall card or duplicating the durable `approval/asked` entry.
        wait_for(&mut cx, "live standalone approval projected", |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection().is_some_and(|session| {
                    session.standalone_approvals.len() == 1
                        && session.standalone_approvals[0].state == StandaloneApprovalState::Pending
                })
            })
        });

        let approval_id = view.read_with(&cx, |view, _| {
            let session = view.current_projection().expect("current Session");
            assert_eq!(
                session.standalone_approvals.len(),
                1,
                "turn {turn_index}: live standalone approval must not duplicate durable approval/asked"
            );
            assert!(
                session
                    .items
                    .iter()
                    .all(|item| !matches!(item, TimelineItem::Tool(_))),
                "turn {turn_index}: standalone approval must never fabricate a TimelineItem::Tool card"
            );
            let approval = &session.standalone_approvals[0];
            assert_eq!(approval.tool_name.as_ref(), "bash");
            assert_eq!(
                approval.reason.as_deref(),
                Some("Metis integration test approval")
            );
            approval.approval_id.clone()
        });

        let dock_id = format!("approval-dock-standalone-{approval_id}");
        let action_button_id = format!("{button_prefix}{approval_id}");

        render(&mut cx);
        cx.update(|window, cx| {
            assert!(window.find(dock_id.clone()).visible());
            assert!(
                !test_support::texts(window)
                    .iter()
                    .any(|item| item.text().contains("View tool call")),
                "turn {turn_index}: standalone ApprovalDock must not render View tool call"
            );
            assert_ne!(window.find(action_button_id.clone()).disabled(), Some(true));
            window.click(action_button_id.clone(), cx);
        });

        // 2. Real Host resolves the approval, emits `approval/decided`, clears the dock,
        //    and lets the turn settle instead of hanging.
        let expected_resolutions = turn_index + 1;
        wait_for(
            &mut cx,
            "real Host settles standalone approval and clears dock",
            |cx| {
                render(cx);
                let dock_gone = cx.update(|window, _| window.try_find(dock_id.clone()).is_none());
                let host_settled = view.read_with(cx, |view, _| {
                    let resolved_count = view.host.as_ref().map_or(0, |host| {
                        host.local
                            .runtime()
                            .output_snapshot()
                            .matches("[metis-test] approval resolved")
                            .count()
                    });
                    let projection_clean = view.current_projection().is_some_and(|session| {
                        session.standalone_approvals.is_empty()
                            && session.execution != ExecutionState::Running
                            && session
                                .items
                                .iter()
                                .all(|item| !matches!(item, TimelineItem::Tool(_)))
                    });
                    resolved_count >= expected_resolutions && projection_clean
                });
                dock_gone && host_settled
            },
        );
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // End-to-end real Host test covering slash-command catalog, execute outcomes, refresh, and durable entries.
fn slash_command_real_host_catalog_execute_and_durable_projection(cx: &mut TestAppContext) {
    use super::{
        EffectResult,
        host_bridge::{HostCommandCatalogState, HostCommandCompletion, HostCommandOutcome},
        host_projection::HostCommandStatus,
    };

    let directory = TestDirectory::new("slash-command-workbench");
    let config = model_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);

    // 1. Wait for Session online + per-session commands/list catalog Ready.
    wait_for(
        &mut cx,
        "session online and slash-command catalog ready",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection().is_some_and(|session| {
                    session.connection == ConnectionState::Online
                        && matches!(
                            view.session_command_catalog_state(&session.key),
                            HostCommandCatalogState::Ready(_)
                        )
                })
            })
        },
    );

    let key = current_key(&view, &cx);
    let descriptors = view.read_with(&cx, |view, _| {
        match view.session_command_catalog_state(&key) {
            HostCommandCatalogState::Ready(list) => list,
            other => panic!("expected Ready command catalog, got {other:?}"),
        }
    });
    let names: Vec<&str> = descriptors.iter().map(|cmd| cmd.name.as_str()).collect();
    for expected in ["compact", "feedback", "goal", "permission", "plan"] {
        assert!(
            names.contains(&expected),
            "expected built-in slash command `{expected}` in {names:?}"
        );
    }

    // 2. Explicit refresh keeps cached descriptors while reloading and settles back to Ready.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.refresh_session_commands(&key, cx);
        });
    });
    wait_for(
        &mut cx,
        "slash-command catalog refresh settles Ready",
        |cx| {
            view.read_with(cx, |view, _| {
                matches!(
                    view.session_command_catalog_state(&key),
                    HostCommandCatalogState::Ready(ref list)
                        if list.iter().any(|cmd| cmd.name == "permission")
                )
            })
        },
    );

    // Helper to execute one slash command and await its settled completion record.
    let run_command = |cx: &mut VisualTestContext, line: &str| -> HostCommandCompletion {
        let req_id = cx.update(|_, cx| {
            view.update(cx, |view, cx| {
                view.execute_session_slash_command(&key, line.to_owned(), Vec::new(), cx)
                    .expect("slash command queued")
            })
        });
        let mut settled: Option<HostCommandCompletion> = None;
        wait_for(cx, "slash command completion settles", |cx| {
            let completions = view.read_with(cx, |view, _| {
                view.take_session_slash_command_completions(&key)
            });
            for completion in completions {
                if completion.request_id == req_id {
                    settled = Some(completion);
                }
            }
            settled.is_some()
        });
        settled.expect("settled completion")
    };

    // 3. `/permission` (no args) succeeds (`MatchedSuccess`) and projects a visible
    //    `TimelineItem::Command` in `session.items`.
    let ok_completion = run_command(&mut cx, "/permission");
    let ok_command_id = match &ok_completion.outcome {
        HostCommandOutcome::MatchedSuccess { command_id, .. } => command_id.clone(),
        other => panic!("expected MatchedSuccess for `/permission`, got {other:?}"),
    };
    wait_for(
        &mut cx,
        "durable Success TimelineItem::Command projected for `/permission`",
        |cx| {
            view.read_with(cx, |view, _| {
                view.session_command_entries(&key).iter().any(|entry| {
                    entry.command_id == ok_command_id
                        && entry.name == "permission"
                        && matches!(entry.status, HostCommandStatus::Success { .. })
                }) && view.current_projection().is_some_and(|session| {
                    matches!(session.commands.catalog, HostCommandCatalogState::Ready(_))
                        && session.items.iter().any(|item| {
                            matches!(
                                item,
                                TimelineItem::Command(cmd)
                                    if cmd.command_id == ok_command_id
                                        && cmd.name == "permission"
                                        && cmd.args.is_none()
                            )
                        })
                })
            })
        },
    );

    // 3b. `/permission workspace-write` (preset switch with args, Success) settles cleanly
    //     and is suppressed from `session.items` to avoid timeline noise.
    let switch_completion = run_command(&mut cx, "/permission workspace-write");
    let switch_command_id = match &switch_completion.outcome {
        HostCommandOutcome::MatchedSuccess { command_id, .. } => command_id.clone(),
        other => panic!("expected MatchedSuccess for `/permission workspace-write`, got {other:?}"),
    };
    wait_for(
        &mut cx,
        "durable Success HostCommandEntry projected and suppressed from timeline for `/permission workspace-write`",
        |cx| {
            view.read_with(cx, |view, _| {
                view.session_command_entries(&key).iter().any(|entry| {
                    entry.command_id == switch_command_id
                        && entry.name == "permission"
                        && entry.args.as_deref() == Some("workspace-write")
                        && matches!(entry.status, HostCommandStatus::Success { .. })
                })
            })
        },
    );
    view.read_with(&cx, |view, _| {
        let session = view.current_projection().expect("active projection");
        assert!(
            !session.items.iter().any(|item| matches!(
                item,
                TimelineItem::Command(cmd) if cmd.command_id == switch_command_id
            )),
            "error-free `/permission <preset>` switch must be suppressed from timeline items"
        );
    });

    // 4. `/permission invalid-preset` fails (`MatchedError`) and projects a visible
    //    `TimelineItem::Command` Error entry.
    let err_completion = run_command(&mut cx, "/permission invalid-preset");
    let err_command_id = match &err_completion.outcome {
        HostCommandOutcome::MatchedError { command_id, text } => {
            assert_ne!(text, "");
            command_id.clone()
        }
        other => panic!("expected MatchedError for `/permission invalid-preset`, got {other:?}"),
    };
    wait_for(
        &mut cx,
        "durable Error TimelineItem::Command projected for `/permission invalid-preset`",
        |cx| {
            view.read_with(cx, |view, _| {
                view.session_command_entries(&key).iter().any(|entry| {
                    entry.command_id == err_command_id
                        && entry.name == "permission"
                        && entry.args.as_deref() == Some("invalid-preset")
                        && matches!(entry.status, HostCommandStatus::Error { ref text } if !text.is_empty())
                }) && view.current_projection().is_some_and(|session| {
                    session.items.iter().any(|item| matches!(
                        item,
                        TimelineItem::Command(cmd)
                            if cmd.command_id == err_command_id
                                && cmd.args.as_deref() == Some("invalid-preset")
                    ))
                })
            })
        },
    );
    let entry_count_before_unmatched =
        view.read_with(&cx, |view, _| view.session_command_entries(&key).len());

    // 5. `/nonexistent-cmd` returns `NotMatched` without creating a durable entry.
    let unmatched = run_command(&mut cx, "/nonexistent-cmd");
    assert_eq!(unmatched.outcome, HostCommandOutcome::NotMatched);
    view.read_with(&cx, |view, _| {
        assert_eq!(
            view.session_in_flight_slash_commands(&key),
            Vec::<(u64, String)>::new()
        );
        assert_eq!(
            view.session_command_entries(&key).len(),
            entry_count_before_unmatched
        );
    });

    // 6. Cancelling a non-existent/already-settled request_id fails closed cleanly.
    let cancel_missing = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.cancel_session_slash_command(&key, 999_999, cx)
        })
    });
    assert_eq!(cancel_missing, EffectResult::Unavailable);
}

const COMPACTION_FIXTURE_JS: &str = r#"const provider = "metis-compact-fixture";
const model = { id: "metis-compact-model", name: "Metis Compact Fixture", inputModalities: ["text"] };

class CompactionFixtureAdapter {
  constructor() {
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
      this.compactionCount += 1;
      const summary = `## Summary\n- Deterministic compaction checkpoint #${this.compactionCount}.`;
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
    const filler = "deterministic-context-detail ".repeat(80);
    const text = `Fixture reply for: ${firstLine}\n\n${filler}`;
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "usage", usage: { inputTokens: 320, outputTokens: 280, totalTokens: 600 } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

export const inject = ["llm"];

export function apply(ctx) {
  ctx.llm.registerAdapter([provider], new CompactionFixtureAdapter());
}
"#;

fn compaction_fixture_config(directory: &TestDirectory) -> LocalSessionConfig {
    let mut config = cold_start_config(directory);
    let fixture = directory.path.join("compaction-fixture.mjs");
    fs::write(&fixture, COMPACTION_FIXTURE_JS).expect("write compaction fixture plugin");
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
        { "insert": [{ "id": "metis-test-compaction-model", "name": fixture }] }
    ]);
    let wrapper = directory.path.join("start-compaction-host.mjs");
    fs::write(
        &wrapper,
        format!(
            r"import {{ writeFile }} from 'node:fs/promises';
import {{ join }} from 'node:path';
import {{ pathToFileURL }} from 'node:url';
await writeFile(join(process.env.DSH_HOME, 'cordis.patch.yml'), JSON.stringify({patch}));
await import(pathToFileURL({entrypoint}));
",
            entrypoint = json!(
                config
                    .local_runtime()
                    .expect("local runtime")
                    .host_entrypoint
            ),
        ),
    )
    .expect("write compaction fixture Host wrapper");
    config
        .local_runtime_mut()
        .expect("local runtime")
        .host_entrypoint = wrapper;
    config
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // End-to-end real Host test covering manual /compact, second compaction with startSeq > endSeq, and upward pagination.
fn compaction_real_host_manual_compact_second_pass_and_older_pagination(cx: &mut TestAppContext) {
    use metis::client::PromptMode;

    use super::{
        CompactionStatus, EffectResult,
        host_bridge::{HostCommandCatalogState, HostCommandCompletion, HostCommandOutcome},
        host_projection::{HostCommandStatus, HostCompactionStatus},
    };

    let directory = TestDirectory::new("compaction-workbench");
    let config = compaction_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);

    wait_for(
        &mut cx,
        "session online, model catalog ready, and slash-command catalog ready",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection().is_some_and(|session| {
                    session.connection == ConnectionState::Online
                        && !session.models.is_empty()
                        && matches!(
                            view.session_command_catalog_state(&session.key),
                            HostCommandCatalogState::Ready(_)
                        )
                })
            })
        },
    );

    let key = current_key(&view, &cx);
    let run_command = |cx: &mut VisualTestContext, line: &str| -> HostCommandCompletion {
        let req_id = cx.update(|_, cx| {
            view.update(cx, |view, cx| {
                view.execute_session_slash_command(&key, line.to_owned(), Vec::new(), cx)
                    .expect("slash command queued")
            })
        });
        let mut settled: Option<HostCommandCompletion> = None;
        wait_for(cx, "slash command completion settles", |cx| {
            let completions = view.read_with(cx, |view, _| {
                view.take_session_slash_command_completions(&key)
            });
            for completion in completions {
                if completion.request_id == req_id {
                    settled = Some(completion);
                }
            }
            settled.is_some()
        });
        settled.expect("settled completion")
    };

    let run_turn = |cx: &mut VisualTestContext,
                    req_id: &str,
                    prompt: String,
                    expected_items: usize| {
        let submitted = view.read_with(cx, |view, _| {
            view.submit_session_prompt(&key, req_id.to_owned(), prompt, PromptMode::Queue)
        });
        assert_eq!(submitted, EffectResult::PromptSubmitted);
        wait_for(cx, req_id, |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection().is_some_and(|session| {
                    let conversation_items = session
                        .items
                        .iter()
                        .filter(|item| {
                            !matches!(item, TimelineItem::Command(_) | TimelineItem::Compaction(_))
                        })
                        .count();
                    session.connection == ConnectionState::Online
                        && session.execution == ExecutionState::Succeeded
                        && conversation_items >= expected_items
                })
            })
        });
    };

    // 1. Fresh Session with no turns: `/compact` returns "No compactable history yet." and zero compaction entries,
    //    and remains a standard `TimelineItem::Command` node (not a `TimelineItem::Compaction`).
    let noop = run_command(&mut cx, "/compact");
    let noop_command_id = match &noop.outcome {
        HostCommandOutcome::MatchedSuccess {
            command_id,
            text,
            source_event_seq,
        } => {
            assert_eq!(text.as_deref(), Some("No compactable history yet."));
            assert_eq!(*source_event_seq, None);
            command_id.clone()
        }
        other => panic!("expected MatchedSuccess no-op for `/compact`, got {other:?}"),
    };
    wait_for(
        &mut cx,
        "no-op `/compact` remains a visible TimelineItem::Command",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection().is_some_and(|session| {
                    session.items.iter().any(|item| {
                        matches!(
                            item,
                            TimelineItem::Command(cmd)
                                if cmd.command_id == noop_command_id && cmd.name == "compact"
                        )
                    })
                })
            })
        },
    );
    view.read_with(&cx, |view, _| {
        assert_eq!(
            view.session_compaction_entries(&key),
            Vec::<super::host_projection::HostCompactionEntry>::new()
        );
        assert!(!view.session_has_active_compaction(&key));
        let session = view.current_projection().expect("active projection");
        assert!(!session.has_active_compaction());
        assert!(
            session
                .items
                .iter()
                .all(|item| !matches!(item, TimelineItem::Compaction(_)))
        );
    });

    // 2. Run two real turns with enough content so manual `/compact` compacts history.
    let turn_filler = "alpha-history-payload ".repeat(90);
    run_turn(
        &mut cx,
        "compact-turn-1",
        format!("COMPACT_TURN_1_ALPHA\n{turn_filler}"),
        2,
    );
    run_turn(
        &mut cx,
        "compact-turn-2",
        format!("COMPACT_TURN_2_BETA\n{turn_filler}"),
        4,
    );

    // 3. First manual `/compact` lands cleanly, links `source_command_id`, preserves all messages,
    //    and hides the compact checkpoint envelope from User timeline items.
    let compact_1 = run_command(&mut cx, "/compact");
    let (cmd1_id, summary_seq_1) = match &compact_1.outcome {
        HostCommandOutcome::MatchedSuccess {
            command_id,
            text: Some(text),
            source_event_seq: Some(summary_seq),
        } => {
            assert!(
                text.starts_with("Compacted "),
                "expected compacted summary text, got {text:?}"
            );
            (command_id.clone(), *summary_seq)
        }
        other => panic!("expected MatchedSuccess for first `/compact`, got {other:?}"),
    };

    wait_for(
        &mut cx,
        "first compaction entry projected as Completed",
        |cx| {
            view.read_with(cx, |view, _| {
                !view.session_has_active_compaction(&key)
                    && view.session_compaction_entries(&key).iter().any(|entry| {
                        entry.source_command_id.as_deref() == Some(cmd1_id.as_str())
                            && entry.status == HostCompactionStatus::Completed
                            && entry.summary_seq == Some(summary_seq_1)
                            && entry.end_seq.is_some()
                    })
            })
        },
    );

    view.read_with(&cx, |view, _| {
        let entries = view.session_compaction_entries(&key);
        let first = entries
            .iter()
            .find(|entry| entry.source_command_id.as_deref() == Some(cmd1_id.as_str()))
            .expect("first manual compaction entry");
        assert!(
            first
                .summary
                .as_deref()
                .is_some_and(|summary| summary.contains("Deterministic compaction checkpoint")),
            "expected non-empty summary, got {:?}",
            first.summary
        );
        assert!(first.start_seq.is_some());
        assert!(first.checkpoint_seq.is_some());
        assert!(first.shadowed_item_count.is_some_and(|count| count >= 2));
        assert!(first.shadowed_token_count.is_some_and(|tokens| tokens > 0));
        assert!(first.shadowed_range.is_some());
        assert!(!view.session_has_active_compaction(&key));

        assert!(
            view.session_command_entries(&key).iter().any(|cmd| {
                cmd.command_id == cmd1_id
                    && cmd.name == "compact"
                    && matches!(
                        cmd.status,
                        HostCommandStatus::Success {
                            source_event_seq: Some(seq),
                            ..
                        } if seq == summary_seq_1
                    )
            }),
            "expected durable command/run + command/done linked to first /compact"
        );

        let session = view.current_projection().expect("active projection");
        assert!(!session.has_active_compaction());
        let conversation_items = session
            .items
            .iter()
            .filter(|item| {
                !matches!(
                    item,
                    TimelineItem::Command(_) | TimelineItem::Compaction(_)
                )
            })
            .count();
        assert_eq!(conversation_items, 4);
        // Manual `/compact` merges `command/run`+`command/done` with `compaction/*` into ONE `TimelineItem::Compaction`.
        assert!(
            !session.items.iter().any(|item| matches!(
                item,
                TimelineItem::Command(cmd) if cmd.command_id == cmd1_id
            )),
            "merged manual `/compact` must not produce a duplicate TimelineItem::Command"
        );
        assert!(
            session.items.iter().any(|item| matches!(
                item,
                TimelineItem::Compaction(compaction)
                    if compaction.source_command_id.as_deref() == Some(cmd1_id.as_str())
                        && compaction.is_manual
                        && compaction.status == CompactionStatus::Completed
                        && compaction
                            .summary
                            .as_deref()
                            .is_some_and(|summary| summary.contains("Deterministic compaction checkpoint"))
            )),
            "expected merged manual TimelineItem::Compaction for first `/compact`"
        );
        assert!(session.items.iter().any(|item| matches!(
            item,
            TimelineItem::User { text, .. } if text.contains("COMPACT_TURN_1_ALPHA")
        )));
        assert!(session.items.iter().any(|item| matches!(
            item,
            TimelineItem::User { text, .. } if text.contains("COMPACT_TURN_2_BETA")
        )));
        assert!(
            !session.items.iter().any(|item| matches!(
                item,
                TimelineItem::User { text, .. }
                    if text.contains("<compacted-summary>")
                        || text.contains("automatically generated checkpoint")
            )),
            "compact checkpoint envelope must not render as a User timeline item"
        );
    });

    // 4. Run Turn 3 (large prompt) followed by Turn 4 so Turn 4's `agent/pre-step` crosses
    //    `thresholdTokens` with `[checkpoint1, asst2, user3, asst3]` on surface and triggers a
    //    compaction whose `surfaceOp` legitimately has `startSeq > endSeq` (`checkpoint1 > asst2`).
    //    Then run a second manual `/compact` on top of that compacted surface.
    let pressure_payload = "context-segment ".repeat(6_500);
    run_turn(
        &mut cx,
        "compact-turn-3",
        format!("COMPACT_TURN_3_GAMMA\n{pressure_payload}"),
        6,
    );
    run_turn(
        &mut cx,
        "compact-turn-4",
        format!("COMPACT_TURN_4_DELTA\n{turn_filler}"),
        8,
    );

    let compact_2 = run_command(&mut cx, "/compact");
    let (cmd2_id, summary_seq_2) = match &compact_2.outcome {
        HostCommandOutcome::MatchedSuccess {
            command_id,
            text: Some(text),
            source_event_seq: Some(summary_seq),
        } => {
            assert!(
                text.starts_with("Compacted "),
                "expected compacted summary text for second pass, got {text:?}"
            );
            (command_id.clone(), *summary_seq)
        }
        other => panic!("expected MatchedSuccess for second `/compact`, got {other:?}"),
    };

    wait_for(
        &mut cx,
        "second manual compaction entry projected as Completed",
        |cx| {
            view.read_with(cx, |view, _| {
                !view.session_has_active_compaction(&key)
                    && view.session_compaction_entries(&key).iter().any(|entry| {
                        entry.source_command_id.as_deref() == Some(cmd2_id.as_str())
                            && entry.status == HostCompactionStatus::Completed
                            && entry.summary_seq == Some(summary_seq_2)
                            && entry.end_seq.is_some()
                    })
            })
        },
    );

    let full_compactions = view.read_with(&cx, |view, _| {
        let session = view.current_projection().expect("active projection");
        assert_eq!(session.connection, ConnectionState::Online);
        let conversation_items = session
            .items
            .iter()
            .filter(|item| {
                !matches!(
                    item,
                    TimelineItem::Command(_) | TimelineItem::Compaction(_)
                )
            })
            .count();
        assert_eq!(conversation_items, 8);
        assert!(
            !session.items.iter().any(|item| matches!(
                item,
                TimelineItem::Command(cmd)
                    if cmd.command_id == cmd1_id || cmd.command_id == cmd2_id
            )),
            "merged manual `/compact` commands must never duplicate as TimelineItem::Command"
        );
        assert!(
            session.items.iter().any(|item| matches!(
                item,
                TimelineItem::Compaction(compaction)
                    if compaction.source_command_id.as_deref() == Some(cmd2_id.as_str())
                        && compaction.is_manual
                        && compaction.status == CompactionStatus::Completed
                        && compaction
                            .summary
                            .as_deref()
                            .is_some_and(|summary| summary.contains("Deterministic compaction checkpoint"))
            )),
            "expected merged manual TimelineItem::Compaction for second `/compact`"
        );
        for marker in [
            "COMPACT_TURN_1_ALPHA",
            "COMPACT_TURN_2_BETA",
            "COMPACT_TURN_3_GAMMA",
            "COMPACT_TURN_4_DELTA",
        ] {
            assert!(
                session.items.iter().any(|item| matches!(
                    item,
                    TimelineItem::User { text, .. } if text.contains(marker)
                )),
                "pre-compaction prompt `{marker}` must stay visible"
            );
        }
        assert!(
            !session.items.iter().any(|item| matches!(
                item,
                TimelineItem::User { text, .. }
                    if text.contains("<compacted-summary>")
                        || text.contains("automatically generated checkpoint")
            )),
            "no compact checkpoint envelope may render as a User timeline item"
        );
        let entries = view.session_compaction_entries(&key);
        assert!(
            entries.iter().any(|entry| {
                entry.status == HostCompactionStatus::Completed
                    && entry
                        .shadowed_range
                        .is_some_and(|(start_seq, end_seq)| start_seq > end_seq)
            }),
            "expected a completed compaction entry with shadowed_range start > end (startSeq > endSeq), got {entries:?}"
        );
        let second = entries
            .iter()
            .find(|entry| entry.source_command_id.as_deref() == Some(cmd2_id.as_str()))
            .expect("second manual compaction entry");
        assert!(
            second
                .summary
                .as_deref()
                .is_some_and(|summary| summary.contains("Deterministic compaction checkpoint")),
            "expected non-empty summary for second manual compaction, got {:?}",
            second.summary
        );
        entries
    });

    // 5. Verify raw durable records include the startSeq > endSeq checkpoint and test upward
    //    `session/events` (`session_page`) pagination starting inside the second compaction so
    //    `load_older_history` recovers BOTH full pre-compaction history AND all compaction summaries.
    let (project_title, generation, full_cursor, records, full_item_ids) =
        read_full_session_page_records(&cx, &view, &key);
    assert!(
        records.iter().filter_map(|rec| rec.get("event")).any(|ev| {
            ev.get("type").and_then(serde_json::Value::as_str) == Some("user/message")
                && ev
                    .pointer("/data/source/kind")
                    .and_then(serde_json::Value::as_str)
                    == Some("compact-checkpoint")
                && ev
                    .pointer("/surfaceOp/startSeq")
                    .and_then(serde_json::Value::as_i64)
                    .zip(
                        ev.pointer("/surfaceOp/endSeq")
                            .and_then(serde_json::Value::as_i64),
                    )
                    .is_some_and(|(start, end)| start > end)
        }),
        "expected durable compact-checkpoint record with surfaceOp.startSeq > surfaceOp.endSeq"
    );

    let split_index = records
        .iter()
        .position(|rec| {
            rec.pointer("/event/seq")
                .and_then(serde_json::Value::as_i64)
                == Some(summary_seq_2)
        })
        .map(|idx| idx + 1)
        .expect("locate second compaction summary seq in durable records");
    assert!(split_index > 0 && split_index < records.len());

    let _event_sender = install_tail_snapshot_bridge_for_test(
        &mut cx,
        &view,
        &key,
        project_title,
        generation,
        full_cursor,
        &records[split_index..],
    );
    let split_compaction_stable_id = view.read_with(&cx, |view, _| {
        assert!(view.history_pagination_for(&key).can_load_older);
        let tail_projection = view.current_projection().expect("tail projection");
        assert!(tail_projection.items.len() < full_item_ids.len());
        let split_entry = view
            .session_compaction_entries(&key)
            .into_iter()
            .find(|entry| entry.source_command_id.as_deref() == Some(cmd2_id.as_str()))
            .expect("tail window includes split compaction entry");
        assert!(
            split_entry.summary.is_none(),
            "tail window starting after summary_seq_2 should not yet have summary text"
        );
        let split_timeline_item = tail_projection
            .items
            .iter()
            .find(|item| {
                matches!(
                    item,
                    TimelineItem::Compaction(compaction)
                        if compaction.source_command_id.as_deref() == Some(cmd2_id.as_str())
                )
            })
            .expect("tail projection includes window-split TimelineItem::Compaction");
        let TimelineItem::Compaction(split_compaction) = split_timeline_item else {
            unreachable!();
        };
        assert_eq!(split_compaction.summary, None);
        assert_eq!(split_compaction.status, CompactionStatus::Completed);
        split_timeline_item.stable_id()
    });

    // Paginate upward until all older pages are loaded from the real Host.
    for _ in 0..8 {
        let can_load = view.read_with(&cx, |view, _| {
            view.history_pagination_for(&key).can_load_older
        });
        if !can_load {
            break;
        }
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                assert!(view.load_older_history(&key, window, cx));
            });
        });
        wait_for(&mut cx, "older compaction history page settles", |cx| {
            view.read_with(cx, |view, _| {
                !view.history_pagination_for(&key).loading_older
            })
        });
    }

    view.read_with(&cx, |view, _| {
        assert_eq!(
            view.history_pagination_for(&key),
            HistoryPaginationView::default()
        );
        let restored_projection = view.current_projection().expect("restored projection");
        let restored_ids: Vec<String> = restored_projection
            .items
            .iter()
            .map(TimelineItem::stable_id)
            .collect();
        assert_eq!(restored_ids, full_item_ids);
        let upgraded = restored_projection
            .items
            .iter()
            .find(|item| item.stable_id() == split_compaction_stable_id)
            .expect("backfilled TimelineItem::Compaction preserves stable_id");
        assert!(
            matches!(
                upgraded,
                TimelineItem::Compaction(compaction)
                    if compaction
                        .summary
                        .as_deref()
                        .is_some_and(|summary| summary.contains("Deterministic compaction checkpoint"))
            ),
            "load_older must upgrade window-split CompactionProjection summary in place"
        );
        assert_eq!(view.session_compaction_entries(&key), full_compactions);
    });
}

// Valid 1x1 RGBA PNG (70 bytes).
const TINY_PNG_BYTES: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x44, 0x41, 0x54, 0x78, 0xDA, 0x63, 0x64, 0xF8, 0xCF, 0x50,
    0x0F, 0x00, 0x03, 0x86, 0x01, 0x80, 0x5A, 0x34, 0x7D, 0x6B, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
];

const ATTACHMENT_WORKBENCH_FIXTURE_JS: &str = r#"const provider = "metis-attach-wb-fixture";
const model = {
  id: "metis-attach-wb-vision",
  name: "Metis Attachment Workbench Fixture",
  inputModalities: ["text", "image"],
};

class AttachmentWorkbenchFixtureAdapter {
  providerInfo(id) {
    return { id, name: "Metis Attachment Workbench Fixture" };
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
    const text = "Workbench attachment fixture acknowledged.";
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "usage", usage: { inputTokens: 16, outputTokens: 6, totalTokens: 22 } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

export const inject = ["llm"];

export function apply(ctx) {
  ctx.llm.registerAdapter([provider], new AttachmentWorkbenchFixtureAdapter());
}
"#;

fn attachment_fixture_config(directory: &TestDirectory) -> LocalSessionConfig {
    let mut config = cold_start_config(directory);
    let fixture = directory.path.join("attachment-workbench-fixture.mjs");
    fs::write(&fixture, ATTACHMENT_WORKBENCH_FIXTURE_JS)
        .expect("write attachment workbench fixture plugin");
    let patch = json!([
        { "id": "llm-deepseek", "disabled": true },
        { "id": "llm-deepseek-account", "disabled": true },
        { "id": "llm-pi-ai", "disabled": true },
        { "id": "session-title-llm", "disabled": true },
        { "id": "agent-default-model", "config": {
            "provider": "metis-attach-wb-fixture", "model": "metis-attach-wb-vision"
        } },
        { "insert": [{ "id": "metis-test-attachment-workbench-model", "name": fixture }] }
    ]);
    let wrapper = directory.path.join("start-attachment-host.mjs");
    fs::write(
        &wrapper,
        format!(
            r"import {{ writeFile }} from 'node:fs/promises';
import {{ join }} from 'node:path';
import {{ pathToFileURL }} from 'node:url';
await writeFile(join(process.env.DSH_HOME, 'cordis.patch.yml'), JSON.stringify({patch}));
await import(pathToFileURL({entrypoint}));
",
            entrypoint = json!(
                config
                    .local_runtime()
                    .expect("local runtime")
                    .host_entrypoint
            ),
        ),
    )
    .expect("write attachment workbench Host wrapper");
    config
        .local_runtime_mut()
        .expect("local runtime")
        .host_entrypoint = wrapper;
    config
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // End-to-end real Host Workbench test covering imageLimits, fileReferences/list, attachment-only prompt preservation, PNG upload, and session/attachment readback.
fn attachment_real_host_workbench_upload_prompt_projection_limits_and_file_refs(
    cx: &mut TestAppContext,
) {
    use metis::client::{FileReferenceKind, PromptMode, PromptPart, UploadedAttachment};

    use super::{EffectResult, host_projection::HostUserAttachment};

    let directory = TestDirectory::new("attachment-workbench");
    let nested_dir = directory.path.join("src/nested");
    fs::create_dir_all(&nested_dir).expect("create workspace nested dir");
    fs::write(nested_dir.join("guide.txt"), "workspace reference guide\n")
        .expect("write workspace guide.txt");
    let upload_source_path = directory.path.join("sample-upload.txt");
    let upload_payload = "workbench uploaded file payload\n";
    fs::write(&upload_source_path, upload_payload).expect("write upload source file");

    let config = attachment_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);

    // 1. Wait for Session online + Host-projected `imageLimits`.
    wait_for(
        &mut cx,
        "session online and imageLimits projection available",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection().is_some_and(|session| {
                    session.connection == ConnectionState::Online
                        && view.session_image_limits(&session.key).is_some()
                })
            })
        },
    );

    let key = current_key(&view, &cx);
    let session_id = key.session_id.clone();

    view.read_with(&cx, |view, _| {
        assert!(view.local_project_client().is_some());
        let limits = view
            .session_image_limits(&key)
            .expect("imageLimits projection must be populated");
        assert!(
            limits.media_types.iter().any(|media| media == "image/png"),
            "expected image/png in imageLimits: {limits:?}"
        );
        assert!(limits.max_image_bytes > 0);
        assert!(limits.max_images_per_message > 0);
        assert!(limits.max_message_image_bytes >= limits.max_image_bytes);
        assert!(limits.max_image_pixels > 0);
        assert!(limits.max_image_dimension > 0);
    });

    // 2. Query `@` file references through the Workbench wrapper.
    let refs_task = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.list_session_file_references(session_id.clone(), "src".to_owned(), cx)
        })
    });
    let references = await_workbench_task(&mut cx, "list_session_file_references", refs_task)
        .expect("list_session_file_references succeeds against real Host");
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
        "expected src/nested/guide.txt candidate, got {references:?}"
    );

    // 3. Upload a file by path and submit an attachment-only prompt; verify it is NOT dropped.
    let file_upload_task = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.upload_session_file_path(
                session_id.clone(),
                upload_source_path.clone(),
                None,
                None,
                cx,
            )
        })
    });
    let uploaded_file = await_workbench_task(&mut cx, "upload_session_file_path", file_upload_task)
        .expect("upload_session_file_path succeeds against real Host");
    let UploadedAttachment::File(file_receipt) = uploaded_file else {
        panic!("expected File receipt for plain file upload, got {uploaded_file:?}");
    };
    assert_eq!(file_receipt.file.name, "sample-upload.txt");
    assert_eq!(
        file_receipt.file.bytes,
        u64::try_from(upload_payload.len()).expect("len fits u64")
    );

    let file_submit = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.prompt_session_parts(
                &key,
                vec![PromptPart::File {
                    receipt_id: file_receipt.receipt_id.clone(),
                }],
                PromptMode::Queue,
                cx,
            )
        })
    });
    assert_eq!(file_submit, EffectResult::PromptSubmitted);

    wait_for(
        &mut cx,
        "attachment-only user message projected with FileAttachmentRef and turn completes",
        |cx| {
            view.read_with(cx, |view, _| {
                let Some(session) = view.current_projection() else {
                    return false;
                };
                let attachments = view.session_user_attachments(&key);
                let has_user_with_file = session.items.iter().any(|item| {
                    matches!(
                        item,
                        TimelineItem::User { id, text, attachments: item_attachments }
                            if text.is_empty()
                                && item_attachments
                                    == &[super::UserAttachmentProjection::File(
                                        file_receipt.file.clone(),
                                    )]
                                && attachments.get(id).is_some_and(|list| {
                                    list == &[HostUserAttachment::File(file_receipt.file.clone())]
                                })
                    )
                });
                let has_reply = session
                    .items
                    .iter()
                    .any(|item| matches!(item, TimelineItem::Model { .. }));
                has_user_with_file && has_reply && !session.prompt_pending
            })
        },
    );
    // Ensure rendering an attachment-only `TimelineItem::User` with empty text never panics.
    render(&mut cx);

    // 4. Upload a 1x1 PNG via `upload_session_file_bytes`, submit it, verify projected image ref,
    //    and verify `fetch_session_attachment` decodes the stored PNG bytes.
    let image_upload_task = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.upload_session_file_bytes(
                session_id.clone(),
                Some("pixel.png".to_owned()),
                Some("image/png".to_owned()),
                TINY_PNG_BYTES.to_vec(),
                cx,
            )
        })
    });
    let uploaded_image =
        await_workbench_task(&mut cx, "upload_session_file_bytes", image_upload_task)
            .expect("upload_session_file_bytes succeeds against real Host");
    let UploadedAttachment::Image(image_receipt) = uploaded_image else {
        panic!("expected Image receipt for PNG upload, got {uploaded_image:?}");
    };
    assert_eq!(image_receipt.image.media_type, "image/png");
    assert_eq!(image_receipt.image.width, 1);
    assert_eq!(image_receipt.image.height, 1);

    let image_submit = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.prompt_session_parts(
                &key,
                vec![
                    PromptPart::Text("Inspect tiny png".to_owned()),
                    PromptPart::File {
                        receipt_id: image_receipt.receipt_id.clone(),
                    },
                ],
                PromptMode::Queue,
                cx,
            )
        })
    });
    assert_eq!(image_submit, EffectResult::PromptSubmitted);

    wait_for(
        &mut cx,
        "image user message projected with ImageAttachmentRef",
        |cx| {
            view.read_with(cx, |view, _| {
                let Some(session) = view.current_projection() else {
                    return false;
                };
                let attachments = view.session_user_attachments(&key);
                session.items.iter().any(|item| {
                    matches!(
                        item,
                        TimelineItem::User { id, text, attachments: item_attachments }
                            if text.as_ref() == "Inspect tiny png"
                                && item_attachments.iter().any(|att| matches!(
                                    att,
                                    super::UserAttachmentProjection::Image {
                                        attachment,
                                        image_index: 0,
                                        offloaded: false,
                                    } if attachment.attachment_id == image_receipt.image.attachment_id
                                ))
                                && attachments.get(id).is_some_and(|list| {
                                    list.iter().any(|att| matches!(
                                        att,
                                        HostUserAttachment::Image {
                                            attachment,
                                            image_index: 0,
                                            offloaded: false,
                                        } if attachment.attachment_id == image_receipt.image.attachment_id
                                    ))
                                })
                    )
                })
            })
        },
    );

    let projected_image_ref = view.read_with(&cx, |view, _| {
        view.session_user_attachments(&key)
            .into_values()
            .flatten()
            .find_map(|att| match att {
                HostUserAttachment::Image { attachment, .. }
                    if attachment.attachment_id == image_receipt.image.attachment_id =>
                {
                    Some(attachment)
                }
                _ => None,
            })
            .expect("projected ImageAttachmentRef")
    });

    let readback_task = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.fetch_session_attachment(session_id.clone(), projected_image_ref.clone(), cx)
        })
    });
    let readback = await_workbench_task(&mut cx, "fetch_session_attachment", readback_task)
        .expect("fetch_session_attachment decodes stored PNG");
    assert_eq!(readback.attachment, projected_image_ref);
    assert_eq!(
        u64::try_from(readback.bytes.len()).expect("len fits u64"),
        projected_image_ref.bytes
    );
    assert!(
        readback.bytes.starts_with(&TINY_PNG_BYTES[..8]),
        "expected PNG header signature in readback bytes, got {:?}",
        &readback.bytes[..readback.bytes.len().min(8)]
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // End-to-end real Host test covering Composer `@` query, directory drill-down, spaced-file insertion, prompt submission, and timeline chip rendering.
fn file_reference_real_host_composer_query_insert_send_and_timeline_chips(cx: &mut TestAppContext) {
    use metis::client::FileReferenceKind;

    use super::composer::FileReferenceState;

    let directory = TestDirectory::new("file-ref-e2e");
    let guides_dir = directory.path.join("guides");
    fs::create_dir_all(&guides_dir).expect("create guides dir");
    fs::write(
        guides_dir.join("architecture notes.md"),
        "# Architecture Notes\n",
    )
    .expect("write spaced guide file");

    let config = attachment_fixture_config(&directory);
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());

    // 1. Wait until the real Host session is online and ready to send prompts.
    wait_for(&mut cx, "session online and ready", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.connection == ConnectionState::Online)
        })
    });

    let composer = view.read_with(&cx, |view, _| view.composer.clone().expect("Composer"));
    let input = composer.read_with(&cx, super::composer::Composer::input_state);

    // 2. Type `@gui` in Composer and wait for real Host `fileReferences/list` to return `guides`.
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_value("Inspect @gui", window, cx);
            input.set_selected_range(12..12, cx);
            input.focus(window, cx);
        });
    });
    render(&mut cx);

    wait_for(
        &mut cx,
        "real Host returns guides directory candidate for @gui",
        |cx| {
            composer.read_with(cx, |composer, _| {
                matches!(
                    composer.file_ref_state(),
                    Some(FileReferenceState::Ready { candidates, .. })
                        if candidates.iter().any(|candidate| {
                            candidate.kind == FileReferenceKind::Directory
                                && candidate.path == "guides"
                        })
                )
            })
        },
    );
    render(&mut cx);

    // 3. Click `guides` to drill down without trailing space and wait for the file with spaces.
    cx.update(|window, cx| {
        assert!(window.find("composer-file-ref-item:guides").visible());
        window.click("composer-file-ref-item:guides", cx);
    });
    render(&mut cx);
    assert_eq!(
        input.read_with(&cx, |input, _| input.value()),
        "Inspect @guides/"
    );

    wait_for(
        &mut cx,
        "real Host returns spaced file candidate inside guides/",
        |cx| {
            composer.read_with(cx, |composer, _| {
                matches!(
                    composer.file_ref_state(),
                    Some(FileReferenceState::Ready { candidates, .. })
                        if candidates.iter().any(|candidate| {
                            candidate.kind == FileReferenceKind::File
                                && candidate.path == "guides/architecture notes.md"
                        })
                )
            })
        },
    );
    render(&mut cx);

    // 4. Select the spaced file candidate and verify auto-quoting + trailing space.
    cx.update(|window, cx| {
        assert!(
            window
                .find("composer-file-ref-item:guides/architecture notes.md")
                .visible()
        );
        window.click("composer-file-ref-item:guides/architecture notes.md", cx);
    });
    render(&mut cx);
    assert_eq!(
        input.read_with(&cx, |input, _| input.value()),
        "Inspect @\"guides/architecture notes.md\" "
    );

    // 5. Append a directory reference, send the prompt, and verify timeline chips render.
    let expected_prompt = "Inspect @\"guides/architecture notes.md\" and @guides/";
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_value(expected_prompt, window, cx);
            input.set_selected_range(expected_prompt.len()..expected_prompt.len(), cx);
        });
    });
    render(&mut cx);
    cx.update(|window, cx| window.click("composer-submit", cx));

    wait_for(
        &mut cx,
        "real Host projects user message with @ file & directory references",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection().is_some_and(|session| {
                    let has_user = session.items.iter().any(|item| {
                        matches!(
                            item,
                            TimelineItem::User { text, .. } if text.as_ref() == expected_prompt
                        )
                    });
                    let has_reply = session
                        .items
                        .iter()
                        .any(|item| matches!(item, TimelineItem::Model { .. }));
                    has_user && has_reply && !session.prompt_pending
                })
            })
        },
    );
    render(&mut cx);

    let user_id = view.read_with(&cx, |view, _| {
        view.current_projection()
            .expect("active projection")
            .items
            .iter()
            .find_map(|item| match item {
                TimelineItem::User { id, text, .. } if text.as_ref() == expected_prompt => {
                    Some(id.clone())
                }
                _ => None,
            })
            .expect("projected user message id")
    });

    cx.update(|window, _| {
        let strip_id = format!("user-file-refs:{user_id}");
        let file_chip_id = format!("user-file-ref-file:{user_id}:0");
        let dir_chip_id = format!("user-file-ref-dir:{user_id}:1");
        assert!(window.find(strip_id).visible());
        assert!(window.find(file_chip_id.clone()).visible());
        assert!(window.find(dir_chip_id.clone()).visible());

        let painted = test_support::texts(window);
        assert!(
            painted.iter().any(|text| {
                text.text() == "@guides/architecture notes.md"
                    && text
                        .path()
                        .iter()
                        .any(|id| format!("{id:?}").contains(&file_chip_id))
            }),
            "expected file chip label in timeline: {painted:?}"
        );
        assert!(
            painted.iter().any(|text| {
                text.text() == "@guides/"
                    && text
                        .path()
                        .iter()
                        .any(|id| format!("{id:?}").contains(&dir_chip_id))
            }),
            "expected directory chip label in timeline: {painted:?}"
        );
    });
}

#[gpui_kit::test]
fn diff_budget_real_host_workbench_overview_file_diff_and_preview(cx: &mut TestAppContext) {
    use metis::session_transport::WorkspaceDiffMode;

    const LIMIT_BYTES: u64 = 524_288;
    const LIMIT_BYTES_USIZE: usize = 524_288;

    let host_dir = TestDirectory::new("diff-budget-wb-host");
    let repo_dir = TestDirectory::new("diff-budget-wb-repo");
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
            .expect("run git fixture command");
        assert!(output.status.success(), "git {args:?} failed");
    };
    git(&["init", "--quiet"]);
    git(&["config", "user.name", "Metis Workbench Diff Test"]);
    git(&["config", "user.email", "metis@example.invalid"]);
    fs::write(repo_dir.path.join("small.rs"), "const X: i32 = 1;\n").expect("write small.rs");
    fs::write(repo_dir.path.join("huge.txt"), "seed\n").expect("write huge.txt");
    git(&["add", "small.rs", "huge.txt"]);
    git(&["commit", "--quiet", "-m", "initial"]);

    fs::write(repo_dir.path.join("small.rs"), "const X: i32 = 2;\n").expect("modify small.rs");
    let huge_body =
        "workbench-diff-budget-line-0123456789abcdef0123456789abcdef01234\n".repeat(9_000);
    assert!(huge_body.len() > LIMIT_BYTES_USIZE);
    fs::write(repo_dir.path.join("huge.txt"), &huge_body).expect("modify huge.txt");
    fs::write(repo_dir.path.join("new_note.md"), "# Note\nUntracked\n").expect("write new_note.md");

    let mut config = cold_start_config(&host_dir);
    config.project_path = Some(repo_dir.path.to_string_lossy().into_owned());
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(&mut cx, "session online for diff budget helpers", |cx| {
        view.read_with(cx, |view, _| {
            view.current_projection()
                .is_some_and(|session| session.connection == ConnectionState::Online)
        })
    });

    let project_id = view.read_with(&cx, |view, _| {
        view.current_projection()
            .expect("current projection")
            .key
            .worktree
            .project
            .project_id
            .clone()
    });

    let overview_task = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.fetch_workspace_diff_overview(project_id.clone(), cx)
        })
    });
    let overview = await_workbench_task(&mut cx, "fetch_workspace_diff_overview", overview_task)
        .expect("fetch_workspace_diff_overview succeeds");
    assert!(matches!(
        overview.mode,
        WorkspaceDiffMode::BudgetFallback {
            limit_bytes: LIMIT_BYTES,
            ..
        }
    ));
    for (path, untracked) in [
        ("small.rs", false),
        ("huge.txt", false),
        ("new_note.md", true),
    ] {
        assert!(
            overview
                .entries
                .iter()
                .any(|e| e.path == path && e.is_untracked() == untracked),
            "missing {path} (untracked={untracked}) in {:?}",
            overview.entries
        );
    }

    let untracked_task = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.fetch_project_file_diff(project_id.clone(), "new_note.md".to_owned(), true, cx)
        })
    });
    let untracked = await_workbench_task(&mut cx, "fetch_project_file_diff", untracked_task)
        .expect("fetch_project_file_diff succeeds for untracked file");
    assert!(untracked.untracked && !untracked.truncated && !untracked.binary);
    assert!(untracked.patch.contains("+++ b/new_note.md"));

    let preview_task = cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.fetch_project_file_preview(project_id, "huge.txt".to_owned(), Some(2048), cx)
        })
    });
    let preview = await_workbench_task(&mut cx, "fetch_project_file_preview", preview_task)
        .expect("fetch_project_file_preview succeeds");
    assert!(preview.truncated && !preview.binary);
    assert_eq!(preview.limit_bytes, 2048);
    assert!(preview.total_bytes > LIMIT_BYTES);
    assert!(preview.content.len() <= 2048);
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // End-to-end real Host test for ReviewRail budget fallback, untracked files, and on-demand per-file diff loading.
fn review_rail_diff_budget_real_host_fallback_untracked_and_per_file_load(cx: &mut TestAppContext) {
    use super::diff_review::{BudgetFallbackMeta, FileDiffLoadState, LoadedFileDiff};

    const LIMIT_BYTES: u64 = 524_288;
    const LIMIT_BYTES_USIZE: usize = 524_288;
    const BINARY_BYTES: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01, 0x02, 0x03, 0xFF, 0xFE, 0x00,
        0x42,
    ];

    let host_dir = TestDirectory::new("review-rail-budget-host");
    let repo_dir = TestDirectory::new("review-rail-budget-repo");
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
            .expect("run git fixture command");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "--quiet"]);
    git(&["config", "user.name", "Metis ReviewRail Test"]);
    git(&["config", "user.email", "metis@example.invalid"]);
    fs::write(repo_dir.path.join("small.rs"), "const VALUE: i32 = 1;\n").expect("write small.rs");
    fs::write(repo_dir.path.join("huge.txt"), "seed\n").expect("write huge.txt");
    git(&["add", "small.rs", "huge.txt"]);
    git(&["commit", "--quiet", "-m", "initial"]);

    // 1. Small modified tracked file, >512 KiB modified tracked file, small untracked text file,
    //    and untracked binary file.
    fs::write(repo_dir.path.join("small.rs"), "const VALUE: i32 = 42;\n").expect("modify small.rs");
    let huge_body =
        "review-rail-real-host-budget-line-0123456789abcdef0123456789abcdef\n".repeat(9_000);
    assert!(huge_body.len() > LIMIT_BYTES_USIZE);
    fs::write(repo_dir.path.join("huge.txt"), &huge_body).expect("modify huge.txt");
    fs::write(
        repo_dir.path.join("new_note.md"),
        "# Untracked Note\nAdded on disk.\n",
    )
    .expect("write new_note.md");
    fs::write(repo_dir.path.join("blob.bin"), BINARY_BYTES).expect("write blob.bin");

    let mut config = cold_start_config(&host_dir);
    config.project_path = Some(repo_dir.path.to_string_lossy().into_owned());
    let (handle, view) = open_cold_start(cx, config);
    let mut cx = visual(handle, cx);
    wait_for(
        &mut cx,
        "session online for ReviewRail real-Host test",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection()
                    .is_some_and(|session| session.connection == ConnectionState::Online)
            })
        },
    );

    // 2. Open ReviewRail and wait for BudgetFallback overview with all 4 files.
    render(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    wait_for(
        &mut cx,
        "ReviewRail BudgetFallback overview with 4 files",
        |cx| {
            view.read_with(cx, |view, cx| {
                view.review_rail.as_ref().is_some_and(|rail| {
                    let review = rail.review.read(cx);
                    review.budget_fallback()
                        == Some(BudgetFallbackMeta {
                            limit_bytes: LIMIT_BYTES,
                        })
                        && review.entries().len() == 4
                })
            })
        },
    );
    render(&mut cx);

    let review = view.read_with(&cx, |view, _| {
        view.review_rail
            .as_ref()
            .expect("ReviewRail")
            .review
            .clone()
    });
    let ordered: Vec<(String, bool)> = review.read_with(&cx, |review, _| {
        review
            .entries()
            .iter()
            .map(|entry| (entry.path.clone(), entry.untracked))
            .collect()
    });
    assert_eq!(
        ordered,
        vec![
            ("huge.txt".to_owned(), false),
            ("small.rs".to_owned(), false),
            ("blob.bin".to_owned(), true),
            ("new_note.md".to_owned(), true),
        ]
    );
    cx.update(|window, _| {
        assert!(window.find("review-rail-budget-banner").visible());
        assert!(window.try_find("worktree-diff-error").is_none());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|item| item.text() == "Worktree · 4 files (2 untracked)")
        );
    });

    // 3. Auto-selected `huge.txt` (index 0) loads on demand with `truncated: true`.
    wait_for(&mut cx, "huge.txt finishes on-demand load", |cx| {
        review.read_with(cx, |review, _| {
            !matches!(
                review.file_load_state("huge.txt"),
                FileDiffLoadState::NotLoaded | FileDiffLoadState::Loading
            )
        })
    });
    review.read_with(&cx, |review, _| match review.file_load_state("huge.txt") {
        FileDiffLoadState::Loaded(LoadedFileDiff::Patch {
            truncated: true,
            untracked: false,
            ..
        }) => {}
        FileDiffLoadState::Error(err) => {
            panic!("huge.txt failed to load truncated diff: {err}");
        }
        FileDiffLoadState::Loaded(LoadedFileDiff::Patch {
            truncated,
            untracked,
            ..
        }) => {
            panic!("huge.txt unexpected patch flags: truncated={truncated}, untracked={untracked}");
        }
        FileDiffLoadState::Loaded(LoadedFileDiff::Binary { .. }) => {
            panic!("huge.txt unexpectedly classified as Binary");
        }
        FileDiffLoadState::Loaded(LoadedFileDiff::TruncatedWithoutPreview { .. }) => {
            panic!("huge.txt unexpectedly classified as TruncatedWithoutPreview");
        }
        FileDiffLoadState::Loaded(LoadedFileDiff::Empty { .. }) => {
            panic!("huge.txt unexpectedly classified as Empty");
        }
        FileDiffLoadState::NotLoaded | FileDiffLoadState::Loading => unreachable!(),
    });
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-truncated-banner").visible());
        assert!(window.find("worktree-diff-content").visible());
        assert!(window.find("review-copy-path").visible());
    });

    // 4. Select `small.rs` (index 1) -> loads full non-truncated tracked diff on demand.
    cx.update(|window, cx| window.click("review-file-1", cx));
    wait_for(&mut cx, "small.rs loads full diff on demand", |cx| {
        review.read_with(cx, |review, _| {
            matches!(
                review.file_load_state("small.rs"),
                FileDiffLoadState::Loaded(LoadedFileDiff::Patch {
                    truncated: false,
                    untracked: false,
                    ..
                })
            )
        })
    });
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-content").visible());
        assert!(window.try_find("worktree-diff-truncated-banner").is_none());
        let mut file = window.within(("diff-file", 0_usize));
        assert_eq!(
            file.within(("old", 0_usize)).find("source").label(),
            Some("const VALUE: i32 = 1;")
        );
        assert_eq!(
            file.within(("new", 0_usize)).find("source").label(),
            Some("const VALUE: i32 = 42;")
        );
    });

    // 5. Select `new_note.md` (index 3) -> loads synthesized untracked diff (`untracked: true`).
    cx.update(|window, cx| window.click("review-file-3", cx));
    wait_for(
        &mut cx,
        "new_note.md loads synthesized untracked diff on demand",
        |cx| {
            review.read_with(cx, |review, _| {
                matches!(
                    review.file_load_state("new_note.md"),
                    FileDiffLoadState::Loaded(LoadedFileDiff::Patch {
                        truncated: false,
                        untracked: true,
                        ..
                    })
                )
            })
        },
    );
    render(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-content").visible());
        assert!(window.find("worktree-diff-untracked-badge").visible());
        let mut file = window.within(("diff-file", 0_usize));
        assert_eq!(
            file.within(("new", 0_usize)).find("source").label(),
            Some("# Untracked Note")
        );
    });

    // 6. Select `blob.bin` (index 2) -> loads untracked binary metadata (`binary: true`).
    cx.update(|window, cx| window.click("review-file-2", cx));
    wait_for(
        &mut cx,
        "blob.bin loads untracked binary metadata on demand",
        |cx| {
            review.read_with(cx, |review, _| {
                matches!(
                    review.file_load_state("blob.bin"),
                    FileDiffLoadState::Loaded(LoadedFileDiff::Binary {
                        untracked: true,
                        total_bytes: Some(bytes),
                    }) if usize::try_from(*bytes).ok() == Some(BINARY_BYTES.len())
                )
            })
        },
    );
    render(&mut cx);
    cx.update(|window, cx| {
        assert!(window.find("worktree-diff-binary").visible());
        let texts = test_support::texts(window);
        assert!(
            texts
                .iter()
                .any(|item| item.text() == "Untracked binary file")
        );
        assert!(texts.iter().any(|item| item.text() == "blob.bin · 16 B"));
        window.click("review-copy-path", cx);
    });
    render(&mut cx);
    let copied = cx.update(|_, cx| cx.read_from_clipboard().and_then(|item| item.text()));
    assert!(
        copied
            .as_deref()
            .is_some_and(|path| path.ends_with("blob.bin")),
        "expected copied path to resolve blob.bin, got {copied:?}"
    );
}

#[cfg(unix)]
#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // End-to-end zero-initial-project remote SSH cold-start + startup restore isolation test.
fn remote_zero_project_cold_start_attaches_catalog_restores_session_and_isolates_host_id(
    cx: &mut TestAppContext,
) {
    use std::os::unix::fs::PermissionsExt as _;
    use std::rc::Rc;

    use gpui_kit::SharedString;
    use metis::{remote_ssh::RemoteSshConfig, runtime::DshSupervisor};

    use super::{
        logical_id,
        restore_state::{
            LOCAL_HOST_ID, RestoreStateStore, WorkbenchRestoreState, restore_state_path_for_host,
        },
    };

    let directory = TestDirectory::new("remote-zero-project-restore");
    let remote_state_root = directory.path.join("remote-home");
    let remote_project = directory.path.join("remote-repo");
    let local_state_root = directory.path.join("local-home");
    fs::create_dir_all(&remote_project).expect("create remote project dir");
    fs::create_dir_all(&local_state_root).expect("create local state root");

    // 1. Boot a real Host in `remote-home/host` and create a session so the remote
    //    catalog has a real persisted session & workspace to restore.
    let layout = crate::HostLayout::locate_from(metis_binary()).expect("locate source Host layout");
    let seed_config = LocalSessionConfig::local_path(
        DshRuntimeConfig {
            metis_executable: layout.executable,
            node_executable: layout.node_executable.clone(),
            host_entrypoint: layout.host_entrypoint,
            home: remote_state_root.join("host"),
            startup_timeout: WAIT,
            shutdown_timeout: Duration::from_secs(15),
        },
        &remote_project,
        DshClientConfig::default(),
        UNIX_EPOCH,
    )
    .expect("seed Host config");
    let seed_session =
        metis::session_transport::LocalSession::start(&DshSupervisor::system(), &seed_config)
            .expect("start Host");
    let seeded_session_id = seed_session
        .session_id()
        .expect("seeded session id")
        .to_owned();
    let seeded_workspace_id = seed_session
        .project()
        .expect("seeded project")
        .project_id
        .clone();

    // 2. Write a lightweight executable fake `ssh` shim backed by Node.js that:
    //    - In probe mode: executes the remote `sh -c ...` command with stdin
    //      forwarded so the stdin-fed `remote_home` path is exercised end-to-end.
    //    - In tunnel mode (`-L 127.0.0.1:<local>:127.0.0.1:<remote>`): opens a
    //      loopback TCP forwarder until killed.
    let fake_ssh_js = directory.path.join("fake-ssh.mjs");
    let fake_ssh = directory.path.join("fake-ssh.sh");
    let connection_json_path = remote_state_root.join("host").join("connection.json");
    let script = "\
import { spawnSync } from 'node:child_process';
import net from 'node:net';
const args = process.argv.slice(2);
const forwardIndex = args.indexOf('-L');
if (forwardIndex >= 0) {
  const spec = args[forwardIndex + 1];
  const parts = spec.split(':');
  const localPort = Number(parts[1]);
  const remotePort = Number(parts[3]);
  const server = net.createServer((client) => {
    const upstream = net.connect({ host: '127.0.0.1', port: remotePort });
    client.pipe(upstream);
    upstream.pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  server.listen(localPort, '127.0.0.1');
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
} else {
  const sepIndex = args.indexOf('--');
  const remoteCmd = sepIndex >= 0 ? args[sepIndex + 2] : args.at(-1);
  const result = spawnSync('sh', ['-c', remoteCmd ?? ''], { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
";
    fs::write(&fake_ssh_js, script).expect("write fake ssh js");
    fs::write(
        &fake_ssh,
        format!(
            "#!/bin/sh\nexec '{}' '{}' \"$@\"\n",
            layout.node_executable.display(),
            fake_ssh_js.display()
        ),
    )
    .expect("write fake ssh wrapper");
    fs::set_permissions(&fake_ssh, fs::Permissions::from_mode(0o755))
        .expect("chmod fake ssh wrapper");

    // 3. Seed isolated remote restore state keyed by `remote_ssh.host_id()`
    //    (and verify local `workbench-state.json` stays untouched).
    let remote_target = "dev@linux";
    let remote_ssh = RemoteSshConfig::new(
        remote_target,
        Some(remote_state_root.to_string_lossy().into_owned()),
    )
    .expect("valid RemoteSshConfig")
    .with_ssh_binary(fake_ssh)
    .with_connect_timeout(WAIT);
    let remote_host_id = remote_ssh.host_id();
    let clock = Rc::new(|| UNIX_EPOCH + Duration::from_secs(1_700_000_000));
    let remote_store = RestoreStateStore::for_host(&local_state_root, &remote_host_id, clock);
    remote_store
        .save(&WorkbenchRestoreState {
            selected_session_id: Some(seeded_session_id.clone()),
            selected_workspace_root: Some(remote_project.to_string_lossy().into_owned()),
            attached_session_ids: vec![seeded_session_id.clone()],
            ..WorkbenchRestoreState::default()
        })
        .expect("seed remote restore state");
    let local_restore_path = restore_state_path_for_host(&local_state_root, LOCAL_HOST_ID);
    assert!(!local_restore_path.exists());

    // 4. Cold-start Workbench in remote mode with `project_path: None` (zero initial project).
    let remote_config = LocalSessionConfig::remote(
        remote_ssh,
        None,
        local_state_root.clone(),
        DshClientConfig::default(),
        UNIX_EPOCH,
    );

    let (handle, view) = open_cold_start(cx, remote_config);
    let mut cx = visual(handle, cx);

    // Wait for remote Host connection first so any SSH or catalog issue fails clearly.
    wait_for(
        &mut cx,
        "remote zero-project cold-start connects to remote Host",
        |cx| {
            view.read_with(cx, |view, _| {
                assert!(
                    !view
                        .host_access
                        .as_ref()
                        .is_some_and(HostAccessState::is_offline),
                    "remote cold-start went offline: access={:?} notice={:?}",
                    view.host_access,
                    view.status_notice
                );
                view.host_access == Some(HostAccessState::ConnectedRemote(remote_target.to_owned()))
                    && view
                        .host
                        .as_ref()
                        .is_some_and(|host| host.local.project().is_none())
            })
        },
    );

    // Wait for catalog-driven startup restore of the saved remote session.
    wait_for(
        &mut cx,
        "remote zero-project cold-start attaches catalog and restores saved session",
        |cx| {
            view.read_with(cx, |view, _| {
                view.current_projection().is_some_and(|session| {
                    session.key.session_id == seeded_session_id
                        && session.key.worktree.project.host_id == remote_host_id
                        && session.connection == ConnectionState::Online
                })
            })
        },
    );

    render(&mut cx);
    assert_host_access(
        &view,
        &mut cx,
        HostAccessState::ConnectedRemote(remote_target.to_owned()),
        "Connected · Remote: dev@linux",
    );

    view.read_with(&cx, |view, cx| {
        assert_eq!(view.host_id(), remote_host_id);
        let tree = view.navigation.read(cx).tree_state(cx);
        let tree_read = tree.read(cx);
        assert!(
            tree_read
                .index_of(&SharedString::from(logical_id("host", &[&remote_host_id])))
                .is_some(),
            "remote host node must be present in sidebar"
        );
        assert!(
            tree_read
                .index_of(&SharedString::from(logical_id(
                    "project",
                    &[&remote_host_id, &seeded_workspace_id]
                )))
                .is_some(),
            "remote workspace node must be keyed by remote host_id"
        );
        assert!(
            tree_read
                .index_of(&SharedString::from(logical_id("host", &["local"])))
                .is_none(),
            "sidebar must not contain a `local` host node in remote mode"
        );
    });
    assert!(
        !local_restore_path.exists(),
        "remote session must never write to local workbench-state.json"
    );

    // Close the Workbench window and tear down its remote tunnel + background
    // sync workers before stopping `seed_session`; stopping the seeded Host
    // first lets still-live catalog/work workers observe the disconnect and
    // burn sequential `WAIT` (30s) remote rediscovery timeouts during teardown.
    cx.update(|window, _| window.remove_window());
    cx.run_until_parked();
    assert!(
        view.read_with(&*cx, |view, _| view.host.is_none()),
        "closing the Workbench window must release its remote Host handle"
    );
    drop(view);
    assert!(
        connection_json_path.is_file(),
        "closing a remote Workbench window must not stop the remote Host"
    );

    drop(seed_session);
}
