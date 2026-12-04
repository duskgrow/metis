#![cfg(unix)]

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
    client::{ApprovalOutcome, ApprovalRequest, DshClient, DshClientConfig},
    headless::HostMode,
    runtime::DshRuntimeConfig,
    session_transport::{LocalSessionConfig, TransportCommand, TransportEvent},
};
use serde_json::json;
use tokio::sync::mpsc;

use super::{
    ConnectionState, ExecutionState, HostAccessState, SessionKey, TimelineItem, Workbench,
    host_bridge::HostSessionBridge, local_host::COLD_START_RESULTS,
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
    LocalSessionConfig {
        runtime: DshRuntimeConfig {
            metis_executable: layout.executable,
            node_executable: layout.node_executable,
            host_entrypoint: layout.host_entrypoint,
            home: directory.path.join("state").join("host"),
            startup_timeout: WAIT,
            shutdown_timeout: Duration::from_secs(15),
        },
        client: DshClientConfig::default(),
        project_path: directory.path.clone(),
        started_at: UNIX_EPOCH,
    }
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
            entrypoint = json!(config.runtime.host_entrypoint),
        ),
    )
    .expect("write model fixture Host wrapper");
    config.runtime.host_entrypoint = wrapper;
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

fn process_running(pid: u32) -> bool {
    let pid = i32::try_from(pid).expect("Host PID fits in i32");
    !matches!(
        nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None),
        Err(nix::errno::Errno::ESRCH)
    )
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Keep the real-Host lifecycle assertions in order.
fn real_host_cold_start_projects_notices_and_cleans_up_on_window_close(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("success");
    let config = cold_start_config(&directory);
    let home = config.runtime.home.clone();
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
        (
            view.current_projection()
                .expect("current Session")
                .key
                .clone(),
            host.local.runtime().id(),
            host.local
                .runtime()
                .host_process_id()
                .expect("running Node Host PID"),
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
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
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
    let home = config.runtime.home.clone();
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
            host.local.session_id().to_owned(),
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
    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Metis Shared · Metis Reasoning + Low")
        );
        window.focus(&model_focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        menu.press("down", cx);
        menu.press("down", cx);
        menu.press("enter", cx);
        window.render_frame(cx);
        let mut submenu = window.within("submenu");
        assert_eq!(submenu.find(0usize).checked(), Some(true));
        submenu.click(1usize, cx);
    });
    render(&mut cx);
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

    render(&mut cx);
    cx.update(|window, cx| {
        window.focus(&model_focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        menu.press("down", cx);
        menu.press("enter", cx);
        window.render_frame(cx);
        let mut submenu = window.within("submenu");
        assert_eq!(submenu.find(0usize).label(), Some("Metis Reasoning"));
        assert_eq!(submenu.find(1usize).checked(), Some(true));
        assert_eq!(submenu.find(3usize).label(), Some("Metis Plain"));
        assert_eq!(submenu.find(4usize).checked(), Some(false));
        submenu.click(4usize, cx);
    });
    render(&mut cx);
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
    render(&mut cx);
    cx.update(|window, _| assert!(window.try_find("session-queue").is_some()));
    assert_host_inbox_empty(&view, &cx);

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

fn assert_host_inbox_empty(view: &Entity<Workbench>, cx: &VisualTestContext) {
    let (url, id) = view.read_with(cx, |view, _| {
        let host = view.host.as_ref().expect("private Host");
        (
            host.local.runtime().auth_url().to_owned(),
            host.local.session_id().to_owned(),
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
        assert_eq!(state["queue"], json!([]));
        client.close().await.expect("close observer");
    });
}

#[gpui_kit::test]
fn cold_start_failure_stays_offline_and_retains_the_stable_home(cx: &mut TestAppContext) {
    let directory = TestDirectory::new("failure");
    let mut config = cold_start_config(&directory);
    config.runtime.metis_executable = directory.path.join("missing-metis");
    let home = config.runtime.home.clone();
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
    let home = config.runtime.home.clone();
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
