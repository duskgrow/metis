//! End-to-end tests for `metis work` covering both offline bridge mode and
//! live Host RPC dual-mode routing.

use std::{
    fs::{self, File, OpenOptions},
    path::{Path, PathBuf},
    process::Command as StdCommand,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use assert_cmd::Command;
use metis::headless::{
    CONNECTION_FILE_NAME, HOST_HOME_NAME, HOST_LOCK_FILE_NAME, SUPPORTED_HOST_PROTOCOL,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt as _, AsyncWriteExt as _},
    net::TcpListener,
};

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        static NEXT_ID: AtomicU64 = AtomicU64::new(0);
        let seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "metis-work-cli-e2e-{}-{tag}-{seq}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create test directory");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn metis_cmd(metis_home: &Path, cwd: &Path) -> Command {
    let mut cmd = Command::cargo_bin(env!("CARGO_PKG_NAME")).expect("metis binary");
    cmd.env("METIS_HOME", metis_home).current_dir(cwd);
    cmd
}

fn run_git(repo: &Path, args: &[&str]) {
    let output = StdCommand::new("git")
        .args(args)
        .current_dir(repo)
        .output()
        .expect("spawn git");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

fn run_json(metis_home: &Path, cwd: &Path, args: &[&str]) -> Value {
    let output = metis_cmd(metis_home, cwd)
        .args(args)
        .output()
        .expect("run metis");
    assert!(
        output.status.success(),
        "metis {args:?} failed (code {:?}):\nstdout: {}\nstderr: {}",
        output.status.code(),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap_or_else(|err| {
        panic!(
            "metis {args:?} stdout is not valid JSON ({err}): {}",
            String::from_utf8_lossy(&output.stdout)
        )
    })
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

fn hold_private_host_lock(state_root: &Path) -> File {
    fs::create_dir_all(state_root).expect("create state root");
    let lock_path = state_root.join(HOST_LOCK_FILE_NAME);
    let mut opts = OpenOptions::new();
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

fn write_connection_json(host_home: &Path, auth_url: &str) {
    let payload = json!({
        "webUrl": "http://127.0.0.1:1234/",
        "authUrl": auth_url,
        "controlAddress": "127.0.0.1:12345",
        "protocol": SUPPORTED_HOST_PROTOCOL,
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "instance": 1,
        "mode": "service",
        "startedAt": 1_700_000_000_000_u64,
    });
    write_private_file(
        &host_home.join(CONNECTION_FILE_NAME),
        payload.to_string().as_bytes(),
    );
}

#[test]
#[allow(clippy::too_many_lines)]
fn offline_bridge_end_to_end_lifecycle_worktree_and_errors() {
    let root = TempDir::new("offline-e2e");
    let metis_home = root.path().join("metis-home");
    let repo = root.path().join("repo");
    let worktree = root.path().join("repo-wt");
    let plain_dir = root.path().join("plain-dir");

    fs::create_dir_all(&repo).expect("create repo");
    fs::create_dir_all(&plain_dir).expect("create plain dir");
    fs::write(repo.join("README.md"), "# Demo\n").expect("write README");
    run_git(&repo, &["init", "--quiet", "-b", "main"]);
    run_git(&repo, &["config", "user.name", "Metis Test"]);
    run_git(&repo, &["config", "user.email", "metis@example.invalid"]);
    run_git(&repo, &["add", "--", "."]);
    run_git(&repo, &["commit", "--quiet", "-m", "initial"]);
    run_git(
        &repo,
        &[
            "worktree",
            "add",
            "--quiet",
            "-b",
            "feature-wt",
            worktree.to_str().expect("utf8 worktree"),
        ],
    );

    // 1. Space resolution: git repo + git worktree normalize to same space; non-git dir is distinct.
    let repo_space = run_json(&metis_home, &repo, &["work", "space", "--json"]);
    assert_eq!(repo_space["action"], "resolve");
    assert_eq!(repo_space["space"]["kind"], "git");
    let git_space_id = repo_space["space"]["id"]
        .as_str()
        .expect("git space id")
        .to_owned();

    let wt_space = run_json(&metis_home, &worktree, &["work", "space", "--json"]);
    assert_eq!(wt_space["space"]["kind"], "git");
    assert_eq!(wt_space["space"]["id"], git_space_id);

    let dir_space = run_json(&metis_home, &plain_dir, &["work", "space", "--json"]);
    assert_eq!(dir_space["space"]["kind"], "directory");
    assert_ne!(dir_space["space"]["id"], git_space_id);

    let spaces_list = run_json(&metis_home, &repo, &["work", "space", "ls", "--json"]);
    assert!(
        spaces_list["spaces"]
            .as_array()
            .expect("spaces array")
            .len()
            >= 2
    );

    // 2. Add goal (approved), child task, and inbox goal.
    let goal = run_json(
        &metis_home,
        &repo,
        &[
            "work",
            "add",
            "Build dual-mode work CLI",
            "--why",
            "Fast local ledger workflow",
            "--goal",
            "Host RPC first with offline bridge fallback",
            "--review",
            "human",
            "--ref",
            "file:crates/metis/src/work_cli.rs",
            "--approve",
            "--json",
        ],
    );
    let goal_id = goal["id"].as_str().expect("goal id").to_owned();
    assert_eq!(goal["kind"], "goal");
    assert_eq!(goal["state"], "todo");
    assert_eq!(goal["intent"]["reviewPolicy"], "human");

    let child = run_json(
        &metis_home,
        &worktree,
        &[
            "work",
            "add",
            "Wire router and renderers",
            "--parent",
            &goal_id,
            "--json",
        ],
    );
    let child_id = child["id"].as_str().expect("child id").to_owned();
    assert_eq!(child["kind"], "task");
    assert_eq!(child["parentId"], goal_id);
    assert_eq!(child["state"], "todo");

    let inbox_item = run_json(
        &metis_home,
        &repo,
        &["work", "add", "Follow-up polish", "--json"],
    );
    let inbox_id = inbox_item["id"].as_str().expect("inbox id").to_owned();
    assert_eq!(inbox_item["state"], "inbox");

    // 3. Default `metis work` runs status with attention buckets + actionable next steps.
    let status_out = metis_cmd(&metis_home, &repo)
        .args(["work"])
        .assert()
        .success()
        .get_output()
        .stdout
        .clone();
    let status_text = String::from_utf8(status_out).expect("utf8 status");
    assert!(status_text.contains(&git_space_id));
    assert!(status_text.contains("Inbox (1):"));
    assert!(status_text.contains(&inbox_id));
    assert!(status_text.contains("Todo (2 ready, 0 blocked):"));
    assert!(status_text.contains("Next steps:"));
    assert!(status_text.contains(&format!("metis work approve {inbox_id}")));

    // 4. `ls --tree` renders parent -> child hierarchy and badges.
    let tree_out = metis_cmd(&metis_home, &repo)
        .args(["work", "ls", "--tree"])
        .assert()
        .success()
        .get_output()
        .stdout
        .clone();
    let tree_text = String::from_utf8(tree_out).expect("utf8 tree");
    assert!(tree_text.contains(&goal_id));
    assert!(tree_text.contains("[human review]"));
    assert!(tree_text.contains(&format!("  └─ {child_id}")));

    // 5. `show <ID>` renders all 4 sections.
    let show_out = metis_cmd(&metis_home, &repo)
        .args(["work", "show", &goal_id])
        .assert()
        .success()
        .get_output()
        .stdout
        .clone();
    let show_text = String::from_utf8(show_out).expect("utf8 show");
    assert!(show_text.contains("=== Intent ==="));
    assert!(show_text.contains("=== Plan ==="));
    assert!(show_text.contains("=== Handoff ==="));
    assert!(show_text.contains("=== Delivery ==="));
    assert!(show_text.contains("Fast local ledger workflow"));
    assert!(show_text.contains("file: crates/metis/src/work_cli.rs"));

    // 6. Edit + search.
    let edited = run_json(
        &metis_home,
        &repo,
        &[
            "work",
            "edit",
            &inbox_id,
            "--title",
            "Polish searchable documentation",
            "--why",
            "Verify edit and search",
            "--json",
        ],
    );
    assert_eq!(edited["intent"]["title"], "Polish searchable documentation");

    let hits = run_json(
        &metis_home,
        &repo,
        &["work", "search", "searchable", "--json"],
    );
    let hits_arr = hits.as_array().expect("search hits array");
    assert_eq!(hits_arr.len(), 1);
    assert_eq!(hits_arr[0]["item"]["id"], inbox_id);

    // 7. Batch create, ls, show, assign, dismiss.
    let created_batch = run_json(
        &metis_home,
        &repo,
        &[
            "work",
            "batch",
            "create",
            "CLI Wave",
            "--rationale",
            "Shared routing changes",
            "--approach",
            "Single work_cli module",
            "--item",
            &goal_id,
            "--json",
        ],
    );
    let batch_id = created_batch["batch"]["id"]
        .as_str()
        .expect("batch id")
        .to_owned();
    assert_eq!(created_batch["batch"]["state"], "active");

    let batches = run_json(&metis_home, &repo, &["work", "batch", "ls", "--json"]);
    assert_eq!(batches["batches"].as_array().expect("batches").len(), 1);

    let assigned = run_json(
        &metis_home,
        &repo,
        &["work", "batch", "assign", &batch_id, &inbox_id, "--json"],
    );
    assert_eq!(assigned["items"][0]["batchId"], batch_id);

    let dismissed = run_json(
        &metis_home,
        &repo,
        &["work", "batch", "dismiss", &batch_id, "--json"],
    );
    assert_eq!(dismissed["batch"]["state"], "dismissed");

    let second_batch = run_json(
        &metis_home,
        &repo,
        &[
            "work",
            "batch",
            "create",
            "Completion Wave",
            "--rationale",
            "Verify batch completion",
            "--approach",
            "End-to-end CLI check",
            "--json",
        ],
    );
    let second_batch_id = second_batch["batch"]["id"]
        .as_str()
        .expect("second batch id")
        .to_owned();
    let completed = run_json(
        &metis_home,
        &repo,
        &["work", "batch", "complete", &second_batch_id, "--json"],
    );
    assert_eq!(completed["action"], "decide");
    assert_eq!(completed["batch"]["id"], second_batch_id);
    assert_eq!(completed["batch"]["state"], "completed");

    let third_batch = run_json(
        &metis_home,
        &repo,
        &[
            "work",
            "batch",
            "create",
            "Human Output Wave",
            "--rationale",
            "Verify human formatting",
            "--approach",
            "CLI render_batch",
            "--json",
        ],
    );
    let third_batch_id = third_batch["batch"]["id"]
        .as_str()
        .expect("third batch id")
        .to_owned();
    let completed_human = metis_cmd(&metis_home, &repo)
        .args(["work", "batch", "complete", &third_batch_id])
        .assert()
        .success()
        .get_output()
        .stdout
        .clone();
    let completed_human_text = String::from_utf8_lossy(&completed_human);
    assert!(
        completed_human_text.contains(&format!("{third_batch_id}  [completed] Human Output Wave")),
        "unexpected human batch complete output: {completed_human_text}"
    );

    // 8. Export JSON to stdout and Markdown to file.
    let export_stdout = metis_cmd(&metis_home, &repo)
        .args(["work", "export", "--format", "json"])
        .assert()
        .success()
        .get_output()
        .stdout
        .clone();
    let exported_doc: Value = serde_json::from_slice(&export_stdout).expect("valid exported json");
    assert_eq!(exported_doc["space"]["id"], git_space_id);

    let md_path = root.path().join("export.md");
    metis_cmd(&metis_home, &repo)
        .args([
            "work",
            "export",
            "--format",
            "markdown",
            "--output",
            md_path.to_str().expect("utf8 md path"),
        ])
        .assert()
        .success();
    let md_content = fs::read_to_string(&md_path).expect("read exported markdown");
    assert!(md_content.contains("Build dual-mode work CLI"));

    // 9. Drop & reopen lifecycle.
    let dropped = run_json(
        &metis_home,
        &repo,
        &[
            "work",
            "drop",
            &inbox_id,
            "--reason",
            "out of scope",
            "--json",
        ],
    );
    assert_eq!(dropped["state"], "dropped");

    let default_ls = run_json(&metis_home, &repo, &["work", "ls", "--json"]);
    assert!(
        !default_ls
            .as_array()
            .expect("ls array")
            .iter()
            .any(|item| item["id"] == inbox_id),
        "dropped items must be hidden from default `metis work ls`"
    );

    let all_ls = run_json(&metis_home, &repo, &["work", "ls", "--all", "--json"]);
    assert!(
        all_ls
            .as_array()
            .expect("ls --all array")
            .iter()
            .any(|item| item["id"] == inbox_id)
    );

    let reopened = run_json(
        &metis_home,
        &repo,
        &[
            "work",
            "reopen",
            &inbox_id,
            "--reason",
            "back in scope",
            "--json",
        ],
    );
    assert_eq!(reopened["state"], "todo");

    // 10. Structured backend error preservation (human + --json).
    let missing_human = metis_cmd(&metis_home, &repo)
        .args(["work", "show", "T-99999"])
        .assert()
        .failure()
        .get_output()
        .stderr
        .clone();
    let missing_stderr = String::from_utf8_lossy(&missing_human);
    assert!(
        missing_stderr.contains("work/not-found"),
        "stderr must expose exact backend code, got: {missing_stderr}"
    );
    assert!(
        missing_stderr.contains("T-99999"),
        "stderr must expose failing item id, got: {missing_stderr}"
    );

    let missing_json = metis_cmd(&metis_home, &repo)
        .args(["work", "show", "T-99999", "--json"])
        .assert()
        .failure()
        .get_output()
        .stderr
        .clone();
    let parsed_err: Value = serde_json::from_slice(&missing_json).unwrap_or_else(|err| {
        panic!(
            "--json error stderr must be valid JSON ({err}): {}",
            String::from_utf8_lossy(&missing_json)
        )
    });
    assert_eq!(parsed_err["ok"], false);
    assert_eq!(parsed_err["error"]["code"], "work/not-found");
    assert_eq!(parsed_err["error"]["details"]["itemId"], "T-99999");

    // 11. Zero ledger files created inside git repo or worktree!
    for dir in [&repo, &worktree] {
        let status = StdCommand::new("git")
            .args(["status", "--porcelain"])
            .current_dir(dir)
            .output()
            .expect("git status");
        assert!(status.status.success());
        assert!(
            status.stdout.is_empty(),
            "git repo {} must stay completely clean of ledger files, got: {}",
            dir.display(),
            String::from_utf8_lossy(&status.stdout)
        );
    }
}

fn mock_work_rpc_result(method: &str, envelope: &Value) -> Value {
    match method {
        "work/status" => json!({
            "ok": true,
            "value": {
                "space": {
                    "id": "live-host-space",
                    "kind": "global",
                    "name": "Live Host Space",
                    "rootPath": null,
                    "gitCommonDir": null,
                    "integrationBranch": null,
                    "createdAt": "2026-12-08T00:00:00Z",
                    "updatedAt": "2026-12-08T00:00:00Z"
                },
                "counts": {
                    "inbox": 0,
                    "todo": 1,
                    "readyTodo": 1,
                    "blockedTodo": 0,
                    "inProgress": 0,
                    "review": 0,
                    "done": 0,
                    "deferred": 0,
                    "dropped": 0
                },
                "needsReview": [],
                "inbox": [],
                "inProgress": [],
                "readyTodo": [{
                    "id": "G-77",
                    "spaceId": "live-host-space",
                    "kind": "goal",
                    "parentId": null,
                    "batchId": null,
                    "state": "todo",
                    "blockedBy": [],
                    "intent": {
                        "title": "Served directly from live Host RPC",
                        "why": "",
                        "goal": "",
                        "reviewPolicy": "auto",
                        "refs": [],
                        "tags": []
                    }
                }],
                "blockedTodo": [],
                "recentDoneCount": 0,
                "suggestedBatches": [],
                "nextActions": [],
                "recentDone": []
            }
        }),
        "work/add" => {
            let title = envelope["payload"]["args"]["request"]["title"]
                .as_str()
                .unwrap_or("untitled");
            json!({
                "ok": true,
                "value": {
                    "id": "G-88",
                    "spaceId": "live-host-space",
                    "kind": "goal",
                    "parentId": null,
                    "batchId": null,
                    "state": "todo",
                    "intent": {
                        "title": title,
                        "why": "",
                        "goal": "",
                        "reviewPolicy": "auto",
                        "refs": [],
                        "tags": []
                    }
                }
            })
        }
        "work/show" => json!({
            "ok": false,
            "error": {
                "code": "work/not-found",
                "message": "live-host domain error sentinel",
                "details": { "source": "live-host", "itemId": "G-404" }
            }
        }),
        _ => json!({
            "ok": false,
            "error": {
                "code": "gateway/not-found",
                "message": format!("unexpected method {method}"),
                "details": {}
            }
        }),
    }
}

async fn spawn_mock_work_host(
    expected_token: String,
    recorded_methods: Arc<Mutex<Vec<String>>>,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock host");
    let addr = listener.local_addr().expect("mock host addr");
    let auth_url = format!("http://{addr}/connect?token={expected_token}");

    let handle = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let expected_token = expected_token.clone();
            let recorded_methods = Arc::clone(&recorded_methods);
            tokio::spawn(async move {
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
                    let valid = request_line.contains(&format!("token={expected_token}"));
                    let response = if valid {
                        "HTTP/1.1 302 Found\r\nLocation: /\r\nSet-Cookie: dsh_session=mock-work-ok; Path=/; HttpOnly\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    } else {
                        "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    };
                    let _ = stream.write_all(response.as_bytes()).await;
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
                let method = path.strip_prefix("/api/").unwrap_or(path).to_owned();
                recorded_methods
                    .lock()
                    .expect("record method")
                    .push(method.clone());

                let result = mock_work_rpc_result(&method, &envelope);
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

    (auth_url, handle)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_host_rpc_routing_and_never_fallback_on_remote_domain_error() {
    let root = TempDir::new("live-rpc");
    let metis_home = root.path().join("metis-home");
    let host_home = metis_home.join(HOST_HOME_NAME);
    let cwd = root.path().join("cwd");
    fs::create_dir_all(&cwd).expect("create cwd");

    let recorded = Arc::new(Mutex::new(Vec::new()));
    let (auth_url, server) =
        spawn_mock_work_host("live-rpc-token".to_owned(), Arc::clone(&recorded)).await;

    let _lock = hold_private_host_lock(&metis_home);
    write_connection_json(&host_home, &auth_url);

    // 1. `metis work status --json` routes through live Host RPC.
    let status = run_json(&metis_home, &cwd, &["work", "status", "--json"]);
    assert_eq!(status["space"]["id"], "live-host-space");
    assert_eq!(status["readyTodo"][0]["id"], "G-77");

    // 2. `metis work add` routes through live Host RPC.
    let added = run_json(
        &metis_home,
        &cwd,
        &["work", "add", "Created via RPC", "--approve", "--json"],
    );
    assert_eq!(added["id"], "G-88");
    assert_eq!(added["intent"]["title"], "Created via RPC");

    // 3. Structured `ClientError::Remote` from live Host MUST NOT fall back to bridge.
    let err_stderr = metis_cmd(&metis_home, &cwd)
        .args(["work", "show", "G-404"])
        .assert()
        .failure()
        .get_output()
        .stderr
        .clone();
    let err_text = String::from_utf8_lossy(&err_stderr);
    assert!(
        err_text.contains("[work/not-found]")
            && err_text.contains("live-host domain error sentinel")
            && err_text.contains("live-host"),
        "must preserve Host Remote error without bridge fallback, got: {err_text}"
    );

    let methods = recorded.lock().expect("methods").clone();
    assert_eq!(methods, vec!["work/status", "work/add", "work/show"]);

    // 4. Dedicated `--home` layout also routes via Host RPC when lock + connection.json live in `--home`.
    let dedicated_home = root.path().join("dedicated-home");
    let _dedicated_lock = hold_private_host_lock(&dedicated_home);
    write_connection_json(&dedicated_home, &auth_url);

    let dedicated_status = run_json(
        &metis_home,
        &cwd,
        &[
            "work",
            "status",
            "--home",
            dedicated_home.to_str().expect("utf8 dedicated home"),
            "--json",
        ],
    );
    assert_eq!(dedicated_status["space"]["id"], "live-host-space");

    server.abort();
}

#[tokio::test]
async fn unreachable_host_with_held_lock_falls_back_cleanly_to_offline_bridge() {
    let root = TempDir::new("unreachable-fallback");
    let metis_home = root.path().join("metis-home");
    let host_home = metis_home.join(HOST_HOME_NAME);
    let cwd = root.path().join("cwd");
    fs::create_dir_all(&cwd).expect("create cwd");

    // Reserve and immediately release a loopback port so TCP connect gets ECONNREFUSED.
    let dead_addr = {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind ephemeral port");
        listener.local_addr().expect("ephemeral addr")
    };
    let _lock = hold_private_host_lock(&metis_home);
    write_connection_json(
        &host_home,
        &format!("http://{dead_addr}/connect?token=stale-token"),
    );

    let status = run_json(&metis_home, &cwd, &["work", "status", "--global", "--json"]);
    assert_eq!(status["space"]["id"], "global");
    assert_eq!(status["space"]["kind"], "global");
}

#[test]
fn live_host_protocol_mismatch_fails_closed_without_bridge_fallback() {
    let root = TempDir::new("protocol-mismatch");
    let metis_home = root.path().join("metis-home");
    let host_home = metis_home.join(HOST_HOME_NAME);
    let cwd = root.path().join("cwd");
    fs::create_dir_all(&cwd).expect("create cwd");

    let _lock = hold_private_host_lock(&metis_home);
    let incompatible = json!({
        "webUrl": "http://127.0.0.1:1234/",
        "authUrl": "http://127.0.0.1:1234/connect?token=do-not-leak-token",
        "controlAddress": "127.0.0.1:12345",
        "protocol": 99,
        "version": "9.9.9",
        "pid": std::process::id(),
        "instance": 1,
        "mode": "service",
        "startedAt": 1_700_000_000_000_u64,
    });
    write_private_file(
        &host_home.join(CONNECTION_FILE_NAME),
        incompatible.to_string().as_bytes(),
    );

    let stderr_json = metis_cmd(&metis_home, &cwd)
        .args(["work", "status", "--global", "--json"])
        .assert()
        .failure()
        .get_output()
        .stderr
        .clone();
    let parsed: Value = serde_json::from_slice(&stderr_json).unwrap_or_else(|err| {
        panic!(
            "--json stderr must be valid JSON ({err}): {}",
            String::from_utf8_lossy(&stderr_json)
        )
    });
    assert_eq!(parsed["ok"], false);
    assert_eq!(parsed["error"]["code"], "metis/work/runtime");
    let msg = parsed["error"]["message"].as_str().expect("error message");
    assert!(msg.contains("protocol 99"), "unexpected error: {msg}");
    assert!(
        !msg.contains("do-not-leak-token"),
        "must not leak launch token: {msg}"
    );
    assert!(
        !metis_home.join("work").join("ledger.db").exists(),
        "offline bridge must not be invoked when a live incompatible Host holds host.lock"
    );
}
