//! Deterministic Workbench projections shared by UI tests and the design probe.

#![allow(dead_code)] // Each build uses a subset of the shared fixtures.

use std::{cell::RefCell, rc::Rc};

#[cfg(feature = "design-probe")]
use gpui_kit::App;
use gpui_kit::{
    AppContext as _, Bounds, Entity, Point, TestAppContext, WindowBounds, WindowHandle,
    WindowOptions, base::Root, px, size,
};
#[cfg(feature = "design-probe")]
use gpui_kit::{Context, Window, component::ThemeMode};

use super::session::{
    ActiveTurn, ApprovalState, ConnectionState, EffectHandler, EffectResult, ExecutionState,
    PermissionCatalogState, QueueItemProjection, SessionCommandState, SessionIntent,
    SessionPermissionState, SessionProjection, TimelineItem, ToolCallProjection, TurnSpan,
    Workbench, WorkbenchProjection,
};
use crate::workbench::{
    history::ApprovalDecision,
    identity::{ProjectKey, SessionKey, ToolCallKey, WorktreeKey},
    stats::{ActivityInput, ContextBreakdown, ContextInput, StatsInput, UsageInput},
};
use metis::client::{
    CatalogModel, ModelEffort, ModelRoute, ModelSelection, PermissionCatalog,
    PermissionPresetOption, PermissionSelection,
};

pub(super) fn session(id: &str) -> SessionKey {
    SessionKey::new(
        WorktreeKey::new(ProjectKey::new("host", "project"), "worktree"),
        id,
    )
}

pub(super) fn selection(model: &str, effort: Option<&str>) -> ModelSelection {
    ModelSelection {
        route: ModelRoute {
            provider: "provider".to_owned(),
            model: model.to_owned(),
        },
        effort: effort.map(str::to_owned),
    }
}

pub(super) fn models() -> Rc<Vec<CatalogModel>> {
    Rc::new(
        [
            ("model-a", "Model A", "Low"),
            ("model-b", "Model B", "High"),
        ]
        .into_iter()
        .map(|(id, name, default)| CatalogModel {
            route: selection(id, None).route,
            name: name.to_owned(),
            provider_name: "Provider".to_owned(),
            default_effort: Some(default.to_owned()),
            efforts: ["Low", "High"]
                .into_iter()
                .map(|name| ModelEffort {
                    id: name.to_owned(),
                    name: name.to_owned(),
                })
                .collect(),
        })
        .collect(),
    )
}

pub(super) fn permission_catalog() -> Rc<PermissionCatalog> {
    let options = vec![
        PermissionPresetOption {
            value: "read-only".to_owned(),
            name: "Read Only".to_owned(),
            description: Some(
                "Inspect files without modifying the workspace or running mutating commands."
                    .to_owned(),
            ),
        },
        PermissionPresetOption {
            value: "workspace-write".to_owned(),
            name: "Workspace Write".to_owned(),
            description: Some(
                "Read and edit files inside the workspace; ask before external commands."
                    .to_owned(),
            ),
        },
        PermissionPresetOption {
            value: "danger-full-access".to_owned(),
            name: "Full Access".to_owned(),
            description: Some(
                "Run commands and edit files without sandbox or approval prompts.".to_owned(),
            ),
        },
    ];
    Rc::new(PermissionCatalog {
        default_options: options.clone(),
        options,
        default_preset: "workspace-write".to_owned(),
    })
}

pub(super) fn permission_state(current: &str) -> SessionPermissionState {
    SessionPermissionState {
        selection: Some(PermissionSelection {
            current_value: current.to_owned(),
        }),
        catalog: PermissionCatalogState::Ready(permission_catalog()),
        pending_preset: None,
        last_error: None,
    }
}

pub(super) fn session_projection(id: &str) -> SessionProjection {
    let key = session(id);
    let call = ToolCallProjection {
        key: ToolCallKey::new(key.clone(), "call-1"),
        title: "read_file".into(),
        arguments: "/workspace/a/long/path.rs".into(),
        cwd: Some("/workspace".into()),
        reason: Some("Verify the current Host snapshot before accepting changes.".into()),
        execution: ExecutionState::NotExecuted,
        approval: ApprovalState::NotRequested,
        output: None,
    };
    SessionProjection {
        key: key.clone(),
        connection: ConnectionState::Online,
        project_title: key.worktree.project.project_id.clone(),
        title: format!("Session {id}"),
        generation: 1,
        execution: ExecutionState::NotExecuted,
        items: Rc::new(vec![
            TimelineItem::User {
                id: "user-1".to_owned(),
                text: "请检查这个文件".into(),
                attachments: Vec::new(),
            },
            TimelineItem::Model {
                id: "model-1".to_owned(),
                markdown: "我会先阅读文件，再保留现有行为。".into(),
            },
            TimelineItem::Tool(call),
        ]),
        turns: Rc::new(vec![TurnSpan {
            number: 1,
            start: 0,
            len: 3,
        }]),
        active_turn: Some(ActiveTurn {
            number: 1,
            steps: 3,
        }),
        standalone_approvals: Vec::new(),
        queue: Vec::new(),
        permission: permission_state("workspace-write"),
        commands: SessionCommandState::default(),
        image_limits: None,
        models: models(),
        initial_selection: Some(selection("model-a", Some("Low"))),
        loading_models: false,
        prompt_pending: false,
        stats: StatsInput {
            activity: Some(ActivityInput {
                turns: 2,
                steps: 3,
                llm_ms: 1200,
                tool_ms: 300,
                ttft_ms: 400,
                ttft_steps: 2,
                decode_ms: 1000,
                decode_tokens: 20,
            }),
            usage: Some(UsageInput {
                uncached_input: 100,
                cache_read: 50,
                cache_write: 0,
                output: 25,
            }),
            context: Some(ContextInput {
                context_window: Some(1000),
                projected_tokens: 250,
                breakdown: Some(ContextBreakdown {
                    system: 50,
                    tools: 50,
                    messages: 150,
                }),
            }),
        },
        subagents: Vec::new(),
    }
}

pub(super) fn rehome(session: &mut SessionProjection, project: &str, worktree: &str) {
    rehome_on_host(session, "host", project, worktree);
}

pub(super) fn rehome_on_host(
    session: &mut SessionProjection,
    host: &str,
    project: &str,
    worktree: &str,
) {
    let key = SessionKey::new(
        WorktreeKey::new(ProjectKey::new(host, project), worktree),
        session.key.session_id.clone(),
    );
    session.key = key.clone();
    project.clone_into(&mut session.project_title);
    for item in Rc::make_mut(&mut session.items).iter_mut() {
        if let TimelineItem::Tool(call) = item {
            call.key = ToolCallKey::new(key.clone(), call.key.call_id.clone());
        }
    }
    for subagent in &mut session.subagents {
        subagent.key.parent = key.clone();
    }
}

pub(super) fn preview() -> WorkbenchProjection {
    WorkbenchProjection {
        sessions: vec![session_projection("one"), session_projection("two")],
    }
}

pub(super) fn pending_preview() -> WorkbenchProjection {
    let mut projection = preview();
    let TimelineItem::Tool(call) = &mut Rc::make_mut(&mut projection.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    call.approval = ApprovalState::Pending;
    projection
}

pub(super) fn decided_preview() -> WorkbenchProjection {
    let mut projection = pending_preview();
    let TimelineItem::Tool(call) = &mut Rc::make_mut(&mut projection.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    call.approval = ApprovalState::Decided(ApprovalDecision::AllowOnce);
    call.execution = ExecutionState::Running;
    call.output = Some("Host output arrives on the original call.".into());
    projection
}

pub(super) fn queued_preview() -> WorkbenchProjection {
    let mut projection = pending_preview();
    projection.sessions[0].queue = vec![
        QueueItemProjection {
            id: "q1".to_owned(),
            text: "排队：先核对 Host 快照".to_owned(),
            has_attachments: false,
            attachment_count: 0,
        },
        QueueItemProjection {
            id: "q2".to_owned(),
            text: "排队：保留现有测试".to_owned(),
            has_attachments: false,
            attachment_count: 0,
        },
    ];
    projection.sessions[1].queue = vec![QueueItemProjection {
        id: "q1".to_owned(),
        text: "第二个 Session 的 Queue".to_owned(),
        has_attachments: false,
        attachment_count: 0,
    }];
    projection
}

/// A Session mid-turn with two queued prompts and no approval in the way, so
/// only the turn boundary decides whether the Queue drains.
pub(super) fn queued_running_preview() -> WorkbenchProjection {
    let mut projection = preview();
    projection.sessions[0].execution = ExecutionState::Running;
    projection.sessions[0].queue = vec![
        QueueItemProjection {
            id: "q1".to_owned(),
            text: "排队：先核对 Host 快照".to_owned(),
            has_attachments: false,
            attachment_count: 0,
        },
        QueueItemProjection {
            id: "q2".to_owned(),
            text: "排队：保留现有测试".to_owned(),
            has_attachments: false,
            attachment_count: 0,
        },
    ];
    projection
}

pub(super) fn ended_queued_preview(execution: ExecutionState) -> WorkbenchProjection {
    let mut projection = queued_running_preview();
    projection.sessions[0].execution = execution;
    projection
}

/// Disconnected while an approval is still pending: the dock must stay
/// visible, keep its context, and explain why the decision is unavailable.
pub(super) fn offline_preview() -> WorkbenchProjection {
    let mut projection = pending_preview();
    for session in &mut projection.sessions {
        session.connection = ConnectionState::Offline;
    }
    projection
}

pub(super) fn stale_preview() -> WorkbenchProjection {
    let mut projection = pending_preview();
    let TimelineItem::Tool(call) = &mut Rc::make_mut(&mut projection.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    call.approval = ApprovalState::Stale;
    projection
}

pub(super) fn post_turn_preview() -> WorkbenchProjection {
    let mut projection = preview();
    let items = Rc::make_mut(&mut projection.sessions[0].items);
    items.push(TimelineItem::User {
        id: "user-2".to_owned(),
        text: "第二条消息".into(),
        attachments: Vec::new(),
    });
    items.push(TimelineItem::Model {
        id: "model-2".to_owned(),
        markdown: "第二条回复".into(),
    });
    projection.sessions[0].turns = Rc::new(vec![
        TurnSpan {
            number: 1,
            start: 0,
            len: 3,
        },
        TurnSpan {
            number: 2,
            start: 3,
            len: 2,
        },
    ]);
    projection.sessions[0].active_turn = None;
    projection.sessions[0].execution = ExecutionState::Succeeded;
    projection
}

/// The `review` probe state: a pending decision plus a queued prompt, so the
/// rail is compared against the densest part of the Session surface.
pub(super) fn review_preview() -> WorkbenchProjection {
    let mut projection = pending_preview();
    projection.sessions[0].queue = vec![QueueItemProjection {
        id: "q1".to_owned(),
        text: "排队：核对 review rail".to_owned(),
        has_attachments: false,
        attachment_count: 0,
    }];
    projection
}

pub(super) fn host_filter_projection() -> WorkbenchProjection {
    let mut projection = preview();
    let mut remote = session_projection("remote");
    rehome_on_host(&mut remote, "build", "metis-host", "release");
    projection.sessions.push(remote);
    projection
}

fn projection_for_state(state: &str) -> Option<WorkbenchProjection> {
    match state {
        "default" => Some(preview()),
        "pending" => Some(pending_preview()),
        "decided" => Some(decided_preview()),
        "queue" => Some(queued_preview()),
        "offline" => Some(offline_preview()),
        "stale" => Some(stale_preview()),
        "review" => Some(review_preview()),
        "post-turn" => Some(post_turn_preview()),
        "host-filter" => Some(host_filter_projection()),
        _ => None,
    }
}

/// Construct and mount a preview without the test harness; used by the
/// `design-probe` subcommand so it renders the same projections as UI tests.
#[cfg(feature = "design-probe")]
fn new_preview(
    projection: WorkbenchProjection,
    review_open: bool,
    theme: ThemeMode,
    text_scale: f32,
    window: &mut Window,
    cx: &mut Context<Workbench>,
) -> Workbench {
    let effects: EffectHandler = Rc::new(RefCell::new(|_| EffectResult::Recorded));
    let mut view = Workbench::new(projection, &effects, text_scale, window, cx);
    view.set_theme(theme, window, cx);
    view.set_design_open_tools(true, cx);
    view.mount(window, cx);
    view.set_design_review(review_open, cx);
    view
}

pub(crate) fn is_known_state(state: &str) -> bool {
    projection_for_state(state).is_some()
}

#[cfg(feature = "design-probe")]
pub(crate) fn open_design_preview(
    state: &str,
    theme: ThemeMode,
    text_scale: f32,
    window: &mut Window,
    cx: &mut App,
) -> Result<Entity<Workbench>, String> {
    let projection = projection_for_state(state).ok_or_else(|| {
        format!(
            "unknown design state {state:?}; expected default, pending, decided, queue, offline, stale, review, post-turn, host-filter"
        )
    })?;
    let review_open = state == "review";
    Ok(cx.new(|cx| new_preview(projection, review_open, theme, text_scale, window, cx)))
}

pub(super) fn open_preview(
    cx: &mut TestAppContext,
    projection: WorkbenchProjection,
) -> (
    WindowHandle<Root>,
    Entity<Workbench>,
    Rc<RefCell<Vec<SessionIntent>>>,
) {
    open_preview_with(cx, projection, EffectResult::Recorded)
}

pub(super) fn open_preview_with(
    cx: &mut TestAppContext,
    projection: WorkbenchProjection,
    effect: EffectResult,
) -> (
    WindowHandle<Root>,
    Entity<Workbench>,
    Rc<RefCell<Vec<SessionIntent>>>,
) {
    open_preview_with_handler(cx, projection, move |_| effect)
}

pub(super) fn open_preview_with_handler(
    cx: &mut TestAppContext,
    projection: WorkbenchProjection,
    effect: impl FnMut(SessionIntent) -> EffectResult + 'static,
) -> (
    WindowHandle<Root>,
    Entity<Workbench>,
    Rc<RefCell<Vec<SessionIntent>>>,
) {
    open_preview_in(cx, projection, (1100., 720.), 1.0, effect)
}

/// Open at the default size with scaled text; used by the A11Y-04 gate.
pub(super) fn open_preview_scaled(
    cx: &mut TestAppContext,
    projection: WorkbenchProjection,
    text_scale: f32,
) -> (
    WindowHandle<Root>,
    Entity<Workbench>,
    Rc<RefCell<Vec<SessionIntent>>>,
) {
    open_preview_in(cx, projection, (1100., 720.), text_scale, |_| {
        EffectResult::Recorded
    })
}

/// Open at an explicit content size; used by the LAY-03 minimum-window gate.
pub(super) fn open_preview_at(
    cx: &mut TestAppContext,
    projection: WorkbenchProjection,
    width: f32,
    height: f32,
) -> (
    WindowHandle<Root>,
    Entity<Workbench>,
    Rc<RefCell<Vec<SessionIntent>>>,
) {
    open_preview_in(cx, projection, (width, height), 1.0, |_| {
        EffectResult::Recorded
    })
}

/// Open at an explicit content size and text scale; used by rail min-window
/// and text-scale gates.
pub(super) fn open_preview_at_scaled(
    cx: &mut TestAppContext,
    projection: WorkbenchProjection,
    width: f32,
    height: f32,
    text_scale: f32,
) -> (
    WindowHandle<Root>,
    Entity<Workbench>,
    Rc<RefCell<Vec<SessionIntent>>>,
) {
    open_preview_in(cx, projection, (width, height), text_scale, |_| {
        EffectResult::Recorded
    })
}

fn open_preview_in(
    cx: &mut TestAppContext,
    projection: WorkbenchProjection,
    (width, height): (f32, f32),
    text_scale: f32,
    mut effect: impl FnMut(SessionIntent) -> EffectResult + 'static,
) -> (
    WindowHandle<Root>,
    Entity<Workbench>,
    Rc<RefCell<Vec<SessionIntent>>>,
) {
    cx.update(gpui_kit::init);
    let intents = Rc::new(RefCell::new(Vec::new()));
    let recorded = Rc::clone(&intents);
    let effects: EffectHandler = Rc::new(RefCell::new(move |intent: SessionIntent| {
        recorded.borrow_mut().push(intent.clone());
        effect(intent)
    }));
    cx.update(|cx| {
        let (window, view) = gpui_kit::open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds {
                    origin: Point::default(),
                    size: size(px(width), px(height)),
                })),
                ..Default::default()
            },
            cx,
            |window, cx| {
                let view =
                    cx.new(|cx| Workbench::new(projection, &effects, text_scale, window, cx));
                view.update(cx, |this, cx| this.mount(window, cx));
                view
            },
        )
        .expect("open Session preview");
        (window.downcast::<Root>().expect("Base Root"), view, intents)
    })
}
