use std::{collections::BTreeSet, ops::Range};

use gpui_kit::{
    Entity, Focusable as _, Role, TestAppContext, VisualTestContext, WindowHandle,
    base::{Root, test_support},
    component::{Theme, ThemeMode, tree::TreeItem},
    px,
    test::TestWindowExt as _,
};

use super::*;
use crate::workbench::preview::*;
use metis::{
    client::{CatalogModel, CatalogProviderFailure, ModelEffort, ModelRoute, ModelSelection},
    session_transport::LocalSessionError,
};

fn visual(handle: WindowHandle<Root>, cx: &TestAppContext) -> VisualTestContext {
    VisualTestContext::from_window(handle.into(), cx)
}

fn settle(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
    });
    cx.run_until_parked();
}

fn confirm_tree_item(
    cx: &mut VisualTestContext,
    tree: &Entity<gpui_kit::component::tree::TreeState>,
    item: &TreeItem,
) {
    cx.update(|window, cx| {
        tree.update(cx, |tree, cx| {
            tree.set_selected_item(Some(item), cx);
            tree.focus(window, cx);
        });
        window.dispatch_action(
            Box::new(gpui_kit::base::actions::Confirm { secondary: false }),
            cx,
        );
    });
    settle(cx);
}

fn choose_host_filter(cx: &mut VisualTestContext, view: &Entity<Workbench>, index: usize) {
    let filter = view.read_with(cx, |view, cx| view.navigation.read(cx).filter_focus());
    cx.update(|window, cx| {
        window.activate_window();
        window.focus(&filter, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        for _ in 0..=index {
            menu.press("down", cx);
        }
        window.press("enter", cx);
    });
    settle(cx);
}

fn input<C: gpui_kit::AppContext>(
    view: &Entity<Workbench>,
    cx: &C,
) -> Entity<gpui_kit::component::input::TextareaState> {
    let composer = view
        .read_with(cx, |view, _| view.composer.clone())
        .expect("Composer");
    composer.read_with(cx, super::composer::Composer::input_state)
}

fn scroller<C: gpui_kit::AppContext>(
    view: &Entity<Workbench>,
    cx: &C,
) -> Entity<gpui_kit::component::message_scroller::MessageScrollerState> {
    let timeline = view
        .read_with(cx, |view, _| view.timeline.clone())
        .expect("Timeline");
    timeline.read_with(cx, super::timeline::SessionTimeline::scroller_state)
}

fn queue_input<C: gpui_kit::AppContext>(
    view: &Entity<Workbench>,
    cx: &C,
    item_id: &str,
) -> Entity<gpui_kit::component::input::TextareaState> {
    let composer = view
        .read_with(cx, |view, _| view.composer.clone())
        .expect("Composer");
    composer
        .read_with(cx, |composer, cx| composer.queue_input(item_id, cx))
        .unwrap_or_else(|| panic!("Queue item {item_id}"))
}

fn set_queue_text(cx: &mut VisualTestContext, view: &Entity<Workbench>, item_id: &str, text: &str) {
    let input = queue_input(view, cx, item_id);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            let end = input.value().len();
            input.set_selected_range(0..end, cx);
            input.focus(window, cx);
        });
        window.render_frame(cx);
        window.input(text, cx);
    });
    settle(cx);
}

fn host_queue_item(
    id: &str,
    text: &str,
    placement: QueuePlacement,
    rpc_id: Option<&str>,
) -> SessionQueuedItem {
    SessionQueuedItem {
        id: id.to_owned(),
        placement,
        rpc_id: rpc_id.map(str::to_owned),
        content: vec![serde_json::json!({ "type": "text", "text": text })],
    }
}

fn set_host_queue(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    key: &SessionKey,
    items: Vec<SessionQueuedItem>,
    paused: bool,
) {
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_host_queue_for_test(
                key,
                HostQueueSnapshot {
                    observed: true,
                    items,
                    paused,
                },
                window,
                cx,
            );
        });
    });
    settle(cx);
}

fn set_draft(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    text: &str,
    selection: Range<usize>,
) {
    let input = input(view, cx);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_value(text, window, cx);
            input.set_selected_range(selection, cx);
            input.focus(window, cx);
        });
    });
    settle(cx);
}

fn replace(cx: &mut VisualTestContext, view: &Entity<Workbench>, projection: WorkbenchProjection) {
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.replace_projection(projection, None, window, cx);
        });
    });
    settle(cx);
}

#[test]
fn active_turn_header_reports_the_four_open_states() {
    assert_eq!(preview().sessions[0].active_turn_header(), None);
    for (projection, expected) in [
        (pending_preview(), "Waiting for approval · 3 steps"),
        (decided_preview(), "Working · 3 steps"),
        (stale_preview(), "Approval expired · 3 steps"),
        (offline_preview(), "Host offline · 3 steps"),
    ] {
        let header = projection.sessions[0]
            .active_turn_header()
            .expect("active Turn header");
        assert_eq!(header.number, 1);
        assert_eq!(header.status.as_ref(), expected);
    }

    let mut one_step = decided_preview();
    one_step.sessions[0].active_turn.as_mut().unwrap().steps = 1;
    assert_eq!(
        one_step.sessions[0]
            .active_turn_header()
            .unwrap()
            .status
            .as_ref(),
        "Working · 1 step"
    );
    one_step.sessions[0].active_turn.as_mut().unwrap().steps = 0;
    assert_eq!(
        one_step.sessions[0]
            .active_turn_header()
            .unwrap()
            .status
            .as_ref(),
        "Working"
    );
}

#[test]
fn active_turn_header_ignores_an_older_turns_stale_decision() {
    let mut projection = two_turn_preview();
    let TimelineItem::Tool(call) = &mut Rc::make_mut(&mut projection.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    call.approval = ApprovalState::Stale;
    let header = projection.sessions[0]
        .active_turn_header()
        .expect("active Turn header");
    assert_eq!(header.number, 2);
    assert_eq!(header.status.as_ref(), "Working · 2 steps");
}

#[gpui_kit::test]
fn slash_command_workbench_intent_routing_risky_permission_dialog_and_completion_delivery(
    cx: &mut TestAppContext,
) {
    let mut projection = preview();
    let key = projection.sessions[0].key.clone();
    Rc::make_mut(&mut projection.sessions[0].items).push(TimelineItem::Command(
        CommandProjection {
            command_id: "cmd-preview-1".to_owned(),
            name: "compact".to_owned(),
            args: Some("keep 2".to_owned()),
            status: CommandStatus::Success {
                text: Some("Compacted 2 turns".into()),
            },
            source_event_seq: Some(42),
            anchor_seq: 42,
        },
    ));
    let (handle, view, intents) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    // 1. Regular slash command routes via `SessionIntent::ExecuteSlashCommand`.
    let exec_result = cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.dispatch_slash_command(&key, "/compact keep 2".to_owned(), None, window, cx)
        })
    });
    assert_eq!(exec_result, EffectResult::Recorded);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::ExecuteSlashCommand {
            session: key.clone(),
            line: "/compact keep 2".to_owned(),
            attachments: Vec::new(),
        }]
    );

    // 2. `/permission danger-full-access` opens the high-risk confirmation Dialog
    //    instead of immediately dispatching `ExecuteSlashCommand`.
    let risky_result = cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.dispatch_slash_command(
                &key,
                "/permission danger-full-access".to_owned(),
                None,
                window,
                cx,
            )
        })
    });
    assert_eq!(risky_result, EffectResult::Recorded);
    assert_eq!(
        intents.borrow().len(),
        1,
        "risky `/permission danger-full-access` must open confirmation Dialog instead of dispatching immediately"
    );
    view.read_with(&cx, |view, _| {
        let pending = view
            .pending_permission_confirmation()
            .expect("high-risk permission confirmation dialog pending");
        assert_eq!(pending.preset, "danger-full-access");
    });

    // 3. Cancel and Refresh intents route cleanly.
    let cancel_result = cx
        .update(|_, cx| view.update(cx, |view, cx| view.cancel_slash_command_intent(&key, 7, cx)));
    assert_eq!(cancel_result, EffectResult::Recorded);
    let refresh_result =
        cx.update(|_, cx| view.update(cx, |view, cx| view.refresh_slash_commands_intent(&key, cx)));
    assert_eq!(refresh_result, EffectResult::Recorded);
    assert_eq!(
        &intents.borrow()[1..],
        &[
            SessionIntent::CancelSlashCommand {
                session: key.clone(),
                request_id: 7,
            },
            SessionIntent::RefreshSlashCommands {
                session: key.clone(),
            },
        ]
    );

    // 4. Settled completions deliver to Composer and stay drainable for diagnostics.
    let completion = CommandCompletion {
        request_id: 7,
        line: "/compact keep 2".to_owned(),
        outcome: CommandOutcome::NotMatched,
    };
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.deliver_slash_command_completion(&key, completion.clone(), window, cx);
        });
    });
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("composer");
    composer.read_with(&cx, |composer, _| {
        assert_eq!(
            composer.last_slash_command_completion(&key),
            Some(&completion)
        );
        assert_eq!(composer.command_state().in_flight_count(), 0);
    });
    view.read_with(&cx, |view, _| {
        assert_eq!(
            view.take_session_slash_command_completions(&key),
            vec![completion]
        );
    });
}

#[test]
fn session_action_availability_is_explicit_for_send_queue_offline_and_empty_draft() {
    assert_eq!(
        super::composer::primary_action(
            ConnectionState::Online,
            ExecutionState::NotExecuted,
            false,
            true,
            "draft",
        ),
        Some(super::composer::ComposerAction::Send)
    );
    assert_eq!(
        super::composer::primary_action(
            ConnectionState::Online,
            ExecutionState::Running,
            false,
            true,
            "draft",
        ),
        Some(super::composer::ComposerAction::Queue)
    );
    assert_eq!(
        super::composer::primary_action(
            ConnectionState::Online,
            ExecutionState::NotExecuted,
            true,
            true,
            "draft",
        ),
        Some(super::composer::ComposerAction::Queue)
    );
    assert_eq!(
        super::composer::primary_action(
            ConnectionState::Offline,
            ExecutionState::NotExecuted,
            false,
            true,
            "draft",
        ),
        None
    );
    assert_eq!(
        super::composer::primary_action(
            ConnectionState::Online,
            ExecutionState::NotExecuted,
            false,
            true,
            "  ",
        ),
        None
    );
}

#[test]
fn session_controller_first_focus_and_overlay_return_are_pure_intents() {
    let projection = preview();
    let snapshot = navigation_snapshot(&projection, projection.sessions[0].key.clone());
    let mut controller = MainViewController::new(&projection.sessions[0], None, snapshot);
    let Some(FocusIntent::Focus(initial)) = controller.take_focus_intent() else {
        panic!("initial focus intent");
    };
    assert_eq!(initial.scope, FocusScope::Shell);
    assert_eq!(initial.anchor.region, Region::Composer);

    controller.model_menu_changed(true, Some(&projection.sessions[0]), None);
    assert_eq!(controller.focus.overlay_depth(), 1);
    let Some(FocusIntent::Focus(overlay)) = controller.take_focus_intent() else {
        panic!("overlay focus intent");
    };
    assert_eq!(
        overlay.scope,
        FocusScope::Overlay("model-effort".to_owned())
    );
    controller.model_menu_changed(false, Some(&projection.sessions[0]), None);
    assert_eq!(controller.focus.overlay_depth(), 0);
    let Some(FocusIntent::CloseOverlay { restore, .. }) = controller.take_focus_intent() else {
        panic!("overlay close intent");
    };
    assert_eq!(restore.anchor.region, Region::Composer);
}

#[gpui_kit::test]
fn worktree_diff_loads_host_patch_and_returns_focus_to_its_entry(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    set_draft(&mut cx, &view, "rail draft", 2..6);

    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    let request_id = match intents.borrow().as_slice() {
        [SessionIntent::GitDiff { request_id, origin }] => {
            assert_eq!(origin, &session("one"));
            *request_id
        }
        intents => panic!("expected one Worktree diff request, got {intents:?}"),
    };
    assert!(view.read_with(&cx, |view, _| matches!(
        view.controller.as_ref().unwrap().navigation.current_view(),
        MainView::Session(_)
    )));
    assert!(view.read_with(&cx, |view, _| {
        view.review_rail
            .as_ref()
            .is_some_and(|rail| rail.source == session("one"))
    }));

    let patch = concat!(
        "diff --git a/example.txt b/example.txt\n",
        "index 1111111..2222222 100644\n",
        "--- a/example.txt\n",
        "+++ b/example.txt\n",
        "@@ -1 +1 @@\n",
        "-before\n",
        "+after\n",
    );
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.apply_git_diff_result(
                GitDiffResult {
                    request_id,
                    result: Ok(patch.to_owned()),
                },
                cx,
            );
        });
    });
    settle(&mut cx);

    let diff_state = view.read_with(&cx, |view, cx| {
        view.review_rail
            .as_ref()
            .expect("ReviewRail")
            .review
            .read(cx)
            .state()
    });
    cx.update(|window, cx| {
        assert!(window.find("session-review-rail").visible());
        assert!(window.find("worktree-diff-content").visible());
        let painted = test_support::texts(window);
        assert!(
            painted
                .iter()
                .any(|text| text.text() == "Worktree · 1 file")
        );
        assert!(painted.iter().any(|text| text.text() == "M"));
        assert!(painted.iter().any(|text| text.text() == "example.txt"));
        assert!(painted.iter().any(|text| text.text() == "+1 −1"));
        let mut file = window.within(("diff-file", 0_usize));
        assert!(
            file.find("collapse-file")
                .label()
                .is_some_and(|label| label.contains("example.txt"))
        );
        assert_eq!(
            file.within(("old", 0_usize)).find("source").label(),
            Some("before")
        );
        assert_eq!(
            file.within(("new", 0_usize)).find("source").label(),
            Some("after")
        );
        window.click("diff-split", cx);
    });
    settle(&mut cx);
    assert_eq!(
        diff_state.read_with(&cx, |state, _| state.mode()),
        gpui_kit::component::diff::DiffMode::Split
    );

    cx.update(|window, cx| window.click("review-rail-close", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_none()));
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "rail draft"
    );
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.selected_range()),
        2..6
    );
    cx.update(|window, _| {
        assert!(window.try_find("session-review-rail").is_none());
        assert_eq!(window.find("worktree-diff").focused(), Some(true));
    });
}

#[gpui_kit::test]
fn empty_worktree_diff_is_marked_stale_after_host_disconnect(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    let request_id = match intents.borrow().as_slice() {
        [SessionIntent::GitDiff { request_id, .. }] => *request_id,
        intents => panic!("expected a Worktree diff request, got {intents:?}"),
    };

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.apply_git_diff_result(
                GitDiffResult {
                    request_id,
                    result: Ok(String::new()),
                },
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, _| assert!(window.find("worktree-diff-empty").visible()));

    let mut offline = preview();
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-empty").visible());
        assert!(window.find("worktree-diff-stale").visible());
        assert!(window.find("session-review-rail").visible());
    });
}

#[gpui_kit::test]
fn offline_worktree_diff_is_explicit_and_sends_no_request(cx: &mut TestAppContext) {
    let mut projection = preview();
    projection.sessions[0].connection = ConnectionState::Offline;
    let (handle, view, intents) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-offline").visible());
        assert!(window.find("session-review-rail").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|text| text.text() == "Host offline")
        );
    });
    assert!(intents.borrow().is_empty());

    cx.update(|window, cx| window.click("review-rail-close", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("session-review-rail").is_none());
        assert_eq!(window.find("worktree-diff").focused(), Some(true));
    });
    assert!(view.read_with(&cx, |view, _| matches!(
        view.controller.as_ref().unwrap().navigation.current_view(),
        MainView::Session(_)
    )));
}

#[gpui_kit::test]
fn escape_closes_review_rail_and_restores_entry_focus(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    set_draft(&mut cx, &view, "escape keeps this", 3..7);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    let entry = view.read_with(&cx, |view, _| view.diff_entry_focus.clone());
    cx.update(|window, cx| entry.focus(window, cx));

    cx.update(|window, cx| window.press("escape", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_none()));
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "escape keeps this"
    );
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.selected_range()),
        3..7
    );
    cx.update(|window, _| {
        assert!(window.try_find("session-review-rail").is_none());
        assert_eq!(window.find("worktree-diff").focused(), Some(true));
    });
}

#[gpui_kit::test]
fn review_rail_sits_beside_chat_with_a_gutter_when_width_allows(cx: &mut TestAppContext) {
    let (handle, _view, _) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        let navigation = window.find("session-navigation").bounds();
        let chat = window.find("session-chat-region").bounds();
        let rail = window.find("session-review-rail").bounds();
        let main = window.find("session-main").bounds();
        assert_eq!(navigation.size.width, px(268.));
        assert!(chat.size.width >= px(480.));
        assert_eq!(rail.size.width, px(380.));
        assert_eq!(rail.origin.x, chat.right() + px(16.));
        assert!(rail.right() <= main.right());
        assert!(window.find("session-review-rail").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|text| text.text() == "Loading the current Worktree diff…")
        );
    });
}

#[gpui_kit::test]
fn review_rail_compacts_chrome_to_keep_chat_usable_at_the_minimum_window(cx: &mut TestAppContext) {
    let (handle, _view, _) = open_preview_at(cx, preview(), 1120., 760.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        let navigation = window.find("session-navigation").bounds();
        let chat = window.find("session-chat-region").bounds();
        let composer = window.find("session-composer-region").bounds();
        let submit = window.find("composer-submit").bounds();
        let rail = window.find("session-review-rail").bounds();
        let main = window.find("session-main").bounds();
        assert_eq!(navigation.size.width, px(240.));
        assert!(chat.size.width >= px(480.));
        assert_eq!(rail.size.width, px(360.));
        assert_eq!(rail.origin.x, chat.right() + px(16.));
        assert!(composer.right() <= rail.left());
        assert!(submit.right() <= rail.left());
        assert!(rail.right() <= main.right());
        assert!(window.find("session-review-rail").visible());
    });
}

#[gpui_kit::test]
fn review_rail_overlays_chat_below_the_side_by_side_threshold(cx: &mut TestAppContext) {
    let (handle, _view, _) = open_preview_at(cx, preview(), 1080., 760.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        let navigation = window.find("session-navigation").bounds();
        let chat = window.find("session-chat-region").bounds();
        let rail = window.find("session-review-rail").bounds();
        let main = window.find("session-main").bounds();
        assert_eq!(navigation.size.width, px(268.));
        assert!(chat.size.width >= px(480.));
        assert_eq!(rail.size.width, px(380.));
        assert!(rail.origin.x < chat.right());
        assert!(rail.right() <= main.right());
        assert!(window.find("session-review-rail").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|text| text.text() == "Loading the current Worktree diff…")
        );
    });
}

#[gpui_kit::test]
fn review_rail_keeps_the_minimum_window_layout_at_scaled_text(cx: &mut TestAppContext) {
    let (handle, _view, _) = open_preview_at_scaled(cx, preview(), 1120., 760., 1.5);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        let navigation = window.find("session-navigation").bounds();
        let chat = window.find("session-chat-region").bounds();
        let rail = window.find("session-review-rail").bounds();
        assert_eq!(navigation.size.width, px(240.));
        assert!(chat.size.width >= px(480.));
        assert_eq!(rail.size.width, px(360.));
        assert_eq!(rail.origin.x, chat.right() + px(16.));
        assert!(rail.right() <= px(1120.));
        assert!(window.find("session-review-rail").visible());
    });
}

#[gpui_kit::test]
fn switching_sessions_in_the_same_worktree_keeps_the_rail_and_retargets_its_request(
    cx: &mut TestAppContext,
) {
    let (handle, view, intents) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    assert_eq!(intents.borrow().len(), 1);

    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
    });
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| {
        view.review_rail
            .as_ref()
            .is_some_and(|rail| rail.source == session("two"))
    }));
    assert!(matches!(
        intents.borrow().as_slice(),
        [
            SessionIntent::GitDiff { origin: first, .. },
            SessionIntent::GitDiff { origin: second, .. },
        ] if first == &session("one") && second == &session("two")
    ));
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.controller
                .as_ref()
                .and_then(MainViewController::current_session)
                .cloned()
        }),
        Some(session("two"))
    );
    cx.update(|window, _| assert!(window.find("session-review-rail").visible()));
}

#[gpui_kit::test]
fn switching_worktrees_closes_the_rail(cx: &mut TestAppContext) {
    let mut projection = preview();
    let other_worktree = crate::workbench::identity::WorktreeKey::new(
        projection.sessions[1].key.worktree.project.clone(),
        "other",
    );
    let other = SessionKey::new(other_worktree, "two");
    projection.sessions[1].key = other.clone();
    let (handle, view, _) = open_preview_at(cx, projection, 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);

    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(other.clone(), window, cx));
    });
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_none()));
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.controller
                .as_ref()
                .and_then(MainViewController::current_session)
                .cloned()
        }),
        Some(other)
    );
    cx.update(|window, _| assert!(window.try_find("session-review-rail").is_none()));
}

#[gpui_kit::test]
fn loaded_patch_goes_stale_when_its_source_disconnects(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    let request_id = match intents.borrow().as_slice() {
        [SessionIntent::GitDiff { request_id, .. }] => *request_id,
        intents => panic!("expected a Worktree diff request, got {intents:?}"),
    };
    let patch = concat!(
        "diff --git a/one.txt b/one.txt\n",
        "--- a/one.txt\n",
        "+++ b/one.txt\n",
        "@@ -1 +1 @@\n",
        "-old one\n",
        "+new one\n",
        "diff --git a/two.txt b/two.txt\n",
        "--- a/two.txt\n",
        "+++ b/two.txt\n",
        "@@ -1 +1 @@\n",
        "-old two\n",
        "+new two\n",
    );
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.apply_git_diff_result(
                GitDiffResult {
                    request_id,
                    result: Ok(patch.to_owned()),
                },
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-content").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|text| text.text() == "Worktree · 2 files")
        );
    });

    let mut offline = preview();
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-stale").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|text| text.text() == "Worktree · 2 files · stale")
        );
    });
}

#[gpui_kit::test]
fn unavailable_diff_effect_is_reported_instead_of_left_loading(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview_with(cx, preview(), EffectResult::Unavailable);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    assert_eq!(intents.borrow().len(), 1);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_some()));
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-error").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|text| text.text() == "Diff unavailable")
        );
    });
}

#[gpui_kit::test]
fn escape_while_the_composer_owns_focus_keeps_the_draft_focused(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    set_draft(&mut cx, &view, "keep typing", 2..7);
    let input_focus = view.read_with(&cx, |view, cx| {
        view.composer
            .as_ref()
            .expect("Composer")
            .read(cx)
            .input_focus(cx)
    });

    cx.update(|window, cx| window.press("escape", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_none()));
    cx.update(|window, _| assert!(input_focus.is_focused(window)));
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "keep typing"
    );
}

#[gpui_kit::test]
fn deleting_the_rail_source_retargets_to_a_surviving_session(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);

    let mut remaining = preview();
    remaining.sessions.remove(0);
    replace(&mut cx, &view, remaining);
    assert!(view.read_with(&cx, |view, _| {
        view.review_rail
            .as_ref()
            .is_some_and(|rail| rail.source == session("two"))
    }));
    cx.update(|window, _| assert!(window.find("session-review-rail").visible()));
}

#[gpui_kit::test]
fn session_send_records_intent_without_clearing_draft_or_faking_host(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    set_draft(&mut cx, &view, "draft to send", 2..7);
    let timeline_len = view.read_with(&cx, |view, _| {
        view.current_projection().unwrap().items.len()
    });
    cx.update(|window, cx| {
        assert_eq!(window.find("composer-submit").label(), Some("Send"));
        window.click("composer-submit", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::Send {
            session: session("one"),
            generation: 1,
            request_id: "metis:test-device:1".to_owned(),
            text: "draft to send".to_owned(),
            mode: PromptMode::Queue,
        }]
    );
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "draft to send"
    );
    assert_eq!(
        view.read_with(&cx, |view, _| view
            .current_projection()
            .unwrap()
            .items
            .len()),
        timeline_len,
        "a locally recorded Send must not synthesize a user message"
    );
}

fn settle_prompt_for_test(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    request_id: &str,
    accepted: bool,
) {
    let composer = view.read_with(cx, |view, _| view.composer.clone().expect("Composer"));
    cx.update(|window, cx| {
        composer.update(cx, |composer, cx| {
            composer.settle_prompt(
                &super::host_bridge::PromptReceipt {
                    session: session("one"),
                    request_id: request_id.to_owned(),
                    accepted,
                },
                window,
                cx,
            );
        });
    });
}

#[gpui_kit::test]
fn late_prompt_acknowledgment_preserves_new_draft(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview_with(cx, preview(), EffectResult::PromptSubmitted);
    let mut cx = visual(handle, cx);
    set_draft(&mut cx, &view, "first draft", 0..0);
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "first draft"
    );
    set_draft(&mut cx, &view, "next draft", 1..5);
    settle_prompt_for_test(&mut cx, &view, "metis:test-device:1", true);
    settle(&mut cx);
    let draft = input(&view, &cx);
    assert_eq!(draft.read_with(&cx, |input, _| input.value()), "next draft");
    assert_eq!(
        draft.read_with(&cx, |input, _| input.selected_range()),
        1..5
    );
}

#[gpui_kit::test]
fn unacknowledged_submit_reuses_request_id_until_draft_is_edited(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview_with(cx, preview(), EffectResult::PromptSubmitted);
    let mut cx = visual(handle, cx);
    set_draft(&mut cx, &view, "possibly admitted prompt", 0..0);
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);
    settle_prompt_for_test(&mut cx, &view, "metis:test-device:1", false);
    settle(&mut cx);

    // Retrying unchanged text while the turn is running reuses the unconfirmed requestId.
    let mut running = preview();
    running.sessions[0].execution = ExecutionState::Running;
    replace(&mut cx, &view, running);
    cx.update(|window, cx| {
        assert_eq!(window.find("composer-submit").label(), Some("Queue"));
        window.click("composer-submit", cx);
    });
    settle(&mut cx);
    settle_prompt_for_test(&mut cx, &view, "metis:test-device:1", false);
    settle(&mut cx);

    // Modifying the draft invalidates transport-retry reuse and mints a fresh requestId.
    set_draft(&mut cx, &view, "edited after timeout", 0..0);
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);

    let recorded = intents.borrow();
    assert_eq!(recorded.len(), 3);
    assert_eq!(
        recorded[0],
        SessionIntent::Send {
            session: session("one"),
            generation: 1,
            request_id: "metis:test-device:1".to_owned(),
            text: "possibly admitted prompt".to_owned(),
            mode: PromptMode::Queue,
        }
    );
    assert_eq!(
        recorded[1],
        SessionIntent::Send {
            session: session("one"),
            generation: 1,
            request_id: "metis:test-device:1".to_owned(),
            text: "possibly admitted prompt".to_owned(),
            mode: PromptMode::Queue,
        }
    );
    assert_eq!(
        recorded[2],
        SessionIntent::Send {
            session: session("one"),
            generation: 1,
            request_id: "metis:test-device:2".to_owned(),
            text: "edited after timeout".to_owned(),
            mode: PromptMode::Queue,
        }
    );
}

#[gpui_kit::test]
fn session_queue_submits_directly_to_host_and_preserves_offline_draft(cx: &mut TestAppContext) {
    let mut running = preview();
    running.sessions[0].execution = ExecutionState::Running;
    let (handle, view, intents) = open_preview_with(cx, running, EffectResult::PromptSubmitted);
    let mut cx = visual(handle, cx);
    set_draft(&mut cx, &view, "draft to queue", 0..5);
    let timeline_len = view.read_with(&cx, |view, _| {
        view.current_projection().unwrap().items.len()
    });
    let before_scroll = scroller(&view, &cx).read_with(&cx, |state, _| state.logical_scroll_top());
    cx.update(|window, cx| {
        assert_eq!(window.find("composer-submit").label(), Some("Queue"));
        window.click("composer-submit", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::Send {
            session: session("one"),
            generation: 1,
            request_id: "metis:test-device:1".to_owned(),
            text: "draft to queue".to_owned(),
            mode: PromptMode::Queue,
        }]
    );
    settle_prompt_for_test(&mut cx, &view, "metis:test-device:1", true);
    settle(&mut cx);
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        ""
    );
    assert_eq!(
        view.read_with(&cx, |view, _| view
            .current_projection()
            .unwrap()
            .items
            .len()),
        timeline_len,
        "Queue must not append a synthetic user message"
    );
    assert_eq!(
        scroller(&view, &cx).read_with(&cx, |state, _| state.logical_scroll_top()),
        before_scroll,
        "Queue must not move the reading position"
    );

    let mut offline = preview();
    offline.sessions[0].connection = ConnectionState::Offline;
    offline.sessions[0].execution = ExecutionState::Running;
    replace(&mut cx, &view, offline);
    set_draft(&mut cx, &view, "offline draft", 0..7);
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);
    assert_eq!(intents.borrow().len(), 1, "Offline cannot submit to Host");
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "offline draft"
    );
}

#[gpui_kit::test]
fn queue_edit_updates_only_target_item_and_preserves_other_sessions(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, queued_preview());
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);
    let first = queue_input(&view, &cx, "q1");
    let second = queue_input(&view, &cx, "q2");
    let first_id = first.entity_id();
    let second_id = second.entity_id();
    let timeline_len = view.read_with(&cx, |view, _| {
        view.current_projection().unwrap().items.len()
    });

    set_queue_text(
        &mut cx,
        &view,
        "q1",
        "排队：先核对 Host 快照，再决定是否扩大测试。",
    );
    assert_eq!(queue_input(&view, &cx, "q1").entity_id(), first_id);
    assert_eq!(queue_input(&view, &cx, "q2").entity_id(), second_id);

    cx.update(|window, cx| {
        first.update(cx, |input, cx| {
            input.set_selected_range(3..9, cx);
            input.focus(window, cx);
        });
    });
    settle(&mut cx);
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.controller.as_ref().unwrap().navigation.focus().clone()
        }),
        FocusAnchor::new(MainView::Session(session("one")), Region::Queue).with_item("q1")
    );

    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
    });
    settle(&mut cx);
    let other = queue_input(&view, &cx, "q1");
    assert_ne!(other.entity_id(), first_id);
    assert_eq!(
        other.read_with(&cx, |input, _| input.value()),
        "第二个 Session 的 Queue"
    );

    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("one"), window, cx));
    });
    settle(&mut cx);
    assert_eq!(queue_input(&view, &cx, "q1").entity_id(), first_id);
    assert_eq!(queue_input(&view, &cx, "q2").entity_id(), second_id);
    assert_eq!(
        first.read_with(&cx, |input, _| input.value()),
        "排队：先核对 Host 快照，再决定是否扩大测试。"
    );
    assert_eq!(
        first.read_with(&cx, |input, _| input.selected_range()),
        3..9
    );
    cx.update(|window, cx| {
        assert!(first.read(cx).focus_handle(cx).is_focused(window));
    });

    // Unchanged Host snapshot preserves local unsaved edit & selection without stealing focus.
    replace(&mut cx, &view, queued_preview());
    assert_eq!(
        first.read_with(&cx, |input, _| input.value()),
        "排队：先核对 Host 快照，再决定是否扩大测试。"
    );
    assert_eq!(
        first.read_with(&cx, |input, _| input.selected_range()),
        3..9
    );
    cx.update(|window, cx| {
        assert!(first.read(cx).focus_handle(cx).is_focused(window));
    });
    assert!(
        intents.borrow().is_empty(),
        "unsaved edit has not been sent"
    );

    // Clicking Save edit sends SessionIntent::EditQueued to the Host.
    cx.update(|window, cx| window.click("queue-save:q1", cx));
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::EditQueued {
            session: session("one"),
            generation: 1,
            item_id: "q1".to_owned(),
            text: "排队：先核对 Host 快照，再决定是否扩大测试。".to_owned(),
        }]
    );
    assert_eq!(
        view.read_with(&cx, |view, _| view
            .current_projection()
            .unwrap()
            .items
            .len()),
        timeline_len
    );
}

#[gpui_kit::test]
fn queue_remove_sends_host_intent_and_preserves_other_sessions(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, queued_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let retained = queue_input(&view, &cx, "q1").entity_id();
    let main = cx.update(|window, _| window.find("session-main").bounds());
    let before = cx.update(|window, _| window.find("session-composer-region").bounds());
    assert_eq!(
        before.origin.y + before.size.height,
        main.origin.y + main.size.height,
        "the composer stays anchored to the window bottom"
    );

    cx.update(|window, cx| window.click("queue-remove:q2", cx));
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::RemoveQueued {
            session: session("one"),
            generation: 1,
            item_id: "q2".to_owned(),
        }]
    );

    // Host observes the removal of q2.
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![host_queue_item(
            "q1",
            "排队：先核对 Host 快照",
            QueuePlacement::Queued,
            None,
        )],
        false,
    );
    assert_eq!(queue_input(&view, &cx, "q1").entity_id(), retained);
    cx.update(|window, _| {
        let painted = test_support::texts(window);
        assert!(
            painted.iter().any(|text| text.text() == "Queue · 1"),
            "{painted:?}"
        );
    });

    // Host removes the last item; composer shrinks cleanly and stays anchored to the bottom.
    set_host_queue(&mut cx, &view, &session("one"), Vec::new(), false);
    assert_eq!(
        view.read_with(&cx, |view, _| view.projection.sessions[1].queue.clone()),
        vec![QueueItemProjection {
            id: "q1".to_owned(),
            text: "第二个 Session 的 Queue".to_owned(),
            has_attachments: false,
            attachment_count: 0,
        }]
    );
    cx.update(|window, _| {
        assert!(window.try_find("session-queue").is_none());
        let after = window.find("session-composer-region").bounds();
        assert!(
            after.size.height < before.size.height,
            "removing the queue lets the composer shrink: {after:?} vs {before:?}"
        );
        assert_eq!(
            after.origin.y + after.size.height,
            main.origin.y + main.size.height,
            "the composer stays anchored to the window bottom"
        );
    });
}

#[gpui_kit::test]
fn host_owned_queue_does_not_auto_dispatch_on_idle(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, queued_running_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    // Host owns queue execution; transitioning to idle must never auto-dispatch from the client.
    replace(
        &mut cx,
        &view,
        ended_queued_preview(ExecutionState::Succeeded),
    );
    assert!(
        intents.borrow().is_empty(),
        "Host owns queue execution; client must not auto-dispatch on idle"
    );
}

#[gpui_kit::test]
fn shared_model_switch_shows_notice_while_running_or_queued(cx: &mut TestAppContext) {
    let mut running = preview();
    running.sessions[0].execution = ExecutionState::Running;
    let (handle, view, intents) = open_preview(cx, running);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let focus = composer.read_with(&cx, super::composer::Composer::menu_focus);

    cx.update(|window, cx| {
        window.focus(&focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        menu.press("down", cx);
        menu.press("right", cx);
        window.render_frame(cx);
        if window.try_find("submenu").is_none() {
            let mut menu = window.within("popup-menu");
            menu.press("left", cx);
            window.render_frame(cx);
        }
        let submenu = window.within("submenu");
        assert_eq!(submenu.find(0usize).label(), Some("Provider"));
        window.press("down", cx);
        window.press("enter", cx);
    });
    settle(&mut cx);

    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::SelectModel {
            session: session("one"),
            generation: 1,
            selection: selection("model-b", Some("High")),
        }]
    );
    let feedback = composer.read_with(&cx, |composer, _| composer.feedback());
    assert!(
        feedback
            .as_deref()
            .is_some_and(|text| text.contains("upcoming steps") && text.contains("queued messages")),
        "Guardrail 1 notice must explain shared model switch impact: {feedback:?}"
    );

    // Host confirms our switch, then another client switches the shared Session back.
    let mut host_confirmed = preview();
    host_confirmed.sessions[0].execution = ExecutionState::Running;
    host_confirmed.sessions[0].initial_selection = Some(selection("model-b", Some("High")));
    replace(&mut cx, &view, host_confirmed);

    let mut remote_switched = preview();
    remote_switched.sessions[0].execution = ExecutionState::Running;
    remote_switched.sessions[0].initial_selection = Some(selection("model-a", Some("Low")));
    replace(&mut cx, &view, remote_switched);
    cx.update(|window, _| {
        assert_eq!(window.find("model-effort").label(), Some("Model A + Low"));
    });
}

#[gpui_kit::test]
fn concurrent_queue_edit_conflict_preserves_local_edits(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, queued_running_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![host_queue_item(
            "q1",
            "Original host text",
            QueuePlacement::Queued,
            Some("metis:other-device:1"),
        )],
        false,
    );

    // User starts editing q1 locally.
    let editor = queue_input(&view, &cx, "q1");
    let editor_id = editor.entity_id();
    set_queue_text(&mut cx, &view, "q1", "My unsaved local edit");

    // Another client modifies q1 on the Host.
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![host_queue_item(
            "q1",
            "Remote client edit",
            QueuePlacement::Queued,
            Some("metis:other-device:1"),
        )],
        false,
    );

    // Local edits must NOT be overwritten; conflict indicator and Overwrite/Discard appear.
    assert_eq!(queue_input(&view, &cx, "q1").entity_id(), editor_id);
    assert_eq!(
        editor.read_with(&cx, |input, _| input.value()),
        "My unsaved local edit"
    );
    cx.update(|window, _| {
        assert!(window.find("queue-conflict:q1").visible());
        assert_eq!(window.find("queue-save:q1").label(), Some("Overwrite edit"));
        assert_eq!(
            window.find("queue-discard:q1").label(),
            Some("Discard edit")
        );
    });

    // Clicking Discard edit adopts the latest Host text without sending an intent.
    cx.update(|window, cx| window.click("queue-discard:q1", cx));
    settle(&mut cx);
    assert_eq!(
        editor.read_with(&cx, |input, _| input.value()),
        "Remote client edit"
    );
    assert!(intents.borrow().is_empty());
}

#[gpui_kit::test]
fn queue_item_not_found_restores_unsaved_edit_to_draft(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, queued_running_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![host_queue_item(
            "q1",
            "Original text",
            QueuePlacement::Queued,
            Some("metis:test-device:1"),
        )],
        false,
    );
    set_queue_text(&mut cx, &view, "q1", "Important edited prompt");
    cx.update(|window, cx| window.click("queue-save:q1", cx));
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::EditQueued {
            session: session("one"),
            generation: 1,
            item_id: "q1".to_owned(),
            text: "Important edited prompt".to_owned(),
        }]
    );

    // Host replies with session/queue-item-not-found because the item was already claimed.
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    cx.update(|window, cx| {
        composer.update(cx, |composer, cx| {
            composer.handle_queue_update_error(
                &super::host_bridge::QueueUpdateError {
                    session: session("one"),
                    item_id: "q1".to_owned(),
                    remote_code: Some("session/queue-item-not-found".to_owned()),
                    message: "queue item not found".to_owned(),
                },
                window,
                cx,
            );
        });
    });
    settle(&mut cx);

    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "Important edited prompt",
        "Guardrail 2 must restore unsaved edit text into the Composer draft"
    );
    let feedback = composer.read_with(&cx, |composer, _| composer.feedback());
    assert!(
        feedback
            .as_deref()
            .is_some_and(|text| text.contains("restored to the draft")),
        "{feedback:?}"
    );
}

#[gpui_kit::test]
fn paused_queue_and_stop_clear_semantics(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, queued_running_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![
            host_queue_item("q1", "Regular queued item", QueuePlacement::Queued, None),
            host_queue_item(
                "q2",
                "Residual steering item",
                QueuePlacement::Steering,
                None,
            ),
        ],
        false,
    );

    // While running with queued items, both Stop and Stop & clear queue are shown.
    cx.update(|window, cx| {
        assert_eq!(window.find("session-stop").label(), Some("Stop"));
        assert_eq!(
            window.find("session-stop-clear-queue").label(),
            Some("Stop & clear queue")
        );
        window.click("session-stop-clear-queue", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::CancelAndClearQueue {
            session: session("one"),
            generation: 1,
            // Steering item is prioritized before regular queued items.
            item_ids: vec!["q2".to_owned(), "q1".to_owned()],
        }]
    );

    // When Host reports paused queue (active && !running && !queue.is_empty()),
    // the Queue paused strip and Clear queue action appear explicitly.
    replace(
        &mut cx,
        &view,
        ended_queued_preview(ExecutionState::Stopped),
    );
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![
            host_queue_item("q1", "Regular queued item", QueuePlacement::Queued, None),
            host_queue_item(
                "q2",
                "Residual steering item",
                QueuePlacement::Steering,
                None,
            ),
        ],
        true,
    );
    cx.update(|window, cx| {
        assert!(window.find("queue-paused-status").visible());
        assert!(window.find("queue-paused-notice").visible());
        assert_eq!(window.find("queue-clear-all").label(), Some("Clear queue"));
        window.click("queue-clear-all", cx);
    });
    settle(&mut cx);
    assert_eq!(
        &intents.borrow()[1..],
        &[
            SessionIntent::RemoveQueued {
                session: session("one"),
                generation: 1,
                item_id: "q2".to_owned(),
            },
            SessionIntent::RemoveQueued {
                session: session("one"),
                generation: 1,
                item_id: "q1".to_owned(),
            },
        ]
    );
}

#[gpui_kit::test]
fn reconnect_lost_acknowledged_prompt_resends_with_fresh_request_id(cx: &mut TestAppContext) {
    let mut running = preview();
    running.sessions[0].execution = ExecutionState::Running;
    let (handle, view, intents) = open_preview_with(cx, running, EffectResult::PromptSubmitted);
    let mut cx = visual(handle, cx);
    set_draft(&mut cx, &view, "queued before shutdown", 0..0);
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);
    settle_prompt_for_test(&mut cx, &view, "metis:test-device:1", true);
    settle(&mut cx);

    // Reconnect on generation 2 with an observed empty Host queue and no matching transcript item.
    let mut reconnected = preview();
    reconnected.sessions[0].generation = 2;
    reconnected.sessions[0].execution = ExecutionState::Stopped;
    replace(&mut cx, &view, reconnected);
    set_host_queue(&mut cx, &view, &session("one"), Vec::new(), false);

    // Lost-submit recovery banner appears; clicking Resend MUST mint a brand-new requestId.
    cx.update(|window, cx| {
        assert!(window.find("composer-lost-submit-banner").visible());
        window.click("composer-resend-lost", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[
            SessionIntent::Send {
                session: session("one"),
                generation: 1,
                request_id: "metis:test-device:1".to_owned(),
                text: "queued before shutdown".to_owned(),
                mode: PromptMode::Queue,
            },
            SessionIntent::Send {
                session: session("one"),
                generation: 2,
                request_id: "metis:test-device:2".to_owned(),
                text: "queued before shutdown".to_owned(),
                mode: PromptMode::Queue,
            },
        ]
    );
}

#[gpui_kit::test]
fn queue_origin_badges_and_steer_actions(cx: &mut TestAppContext) {
    let mut running = preview();
    running.sessions[0].execution = ExecutionState::Running;
    let (handle, view, intents) = open_preview(cx, running);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    cx.update(|_, cx| {
        composer.update(cx, |composer, _| {
            composer.set_device_id_for_test("workstation-a");
        });
    });

    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![
            host_queue_item(
                "q-local",
                "Local queued prompt",
                QueuePlacement::Queued,
                Some("metis:workstation-a:1"),
            ),
            host_queue_item(
                "q-remote",
                "Remote queued prompt",
                QueuePlacement::Steering,
                Some("metis:laptop-b:9"),
            ),
        ],
        false,
    );

    cx.update(|window, cx| {
        let local_origin = window.within("queue-origin:q-local").elements();
        assert!(
            local_origin
                .iter()
                .any(|el| el.value() == Some("This device")),
            "{local_origin:?}"
        );
        let remote_origin = window.within("queue-origin:q-remote").elements();
        assert!(
            remote_origin
                .iter()
                .any(|el| el.value() == Some("Other device")),
            "{remote_origin:?}"
        );
        assert!(window.find("queue-placement:q-remote").visible());
        assert!(window.try_find("queue-steer:q-remote").is_none());
        assert_eq!(
            window.find("queue-steer:q-local").label(),
            Some("Steer now")
        );
        window.click("queue-steer:q-local", cx);
    });
    settle(&mut cx);

    set_draft(&mut cx, &view, "direct steer from draft", 0..0);
    cx.update(|window, cx| {
        assert_eq!(window.find("composer-steer").label(), Some("Steer"));
        window.click("composer-steer", cx);
    });
    settle(&mut cx);

    assert_eq!(
        intents.borrow().as_slice(),
        &[
            SessionIntent::SteerQueued {
                session: session("one"),
                generation: 1,
                item_id: "q-local".to_owned(),
            },
            SessionIntent::Send {
                session: session("one"),
                generation: 1,
                request_id: "metis:workstation-a:1".to_owned(),
                text: "direct steer from draft".to_owned(),
                mode: PromptMode::Steer,
            },
        ]
    );
}

#[allow(clippy::too_many_lines)]
#[gpui_kit::test]
fn reconnect_does_not_replay_queue_or_revive_stale_approval(cx: &mut TestAppContext) {
    let mut offline = queued_preview();
    offline.sessions[0].connection = ConnectionState::Offline;
    let (handle, view, intents) = open_preview(cx, offline);
    let mut cx = visual(handle, cx);
    set_draft(&mut cx, &view, "重连期间保留草稿", 0..4);
    let draft = input(&view, &cx);
    let selection_before = draft.read_with(&cx, |input, _| input.selected_range());
    let queue = view.read_with(&cx, |view, _| {
        view.current_projection().unwrap().queue.clone()
    });
    let timeline_len = view.read_with(&cx, |view, _| {
        view.current_projection().unwrap().items.len()
    });
    cx.update(|window, cx| {
        assert_eq!(window.find("approval-allow-call-1").disabled(), Some(true));
        window.click("approval-allow-call-1", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(window.find("composer-submit").disabled(), Some(true));
        window.click("composer-submit", cx);
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());

    let mut reconnected = queued_preview();
    reconnected.sessions[0].generation = 8;
    reconnected.sessions[0].execution = ExecutionState::Unknown;
    let TimelineItem::Tool(call) = &mut Rc::make_mut(&mut reconnected.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    call.approval = ApprovalState::Stale;
    call.execution = ExecutionState::Unknown;
    call.output = Some("Execution: Unknown · Not replayed".into());
    replace(&mut cx, &view, reconnected);
    assert!(
        intents.borrow().is_empty(),
        "reconnect must not replay intents"
    );
    assert_eq!(input(&view, &cx).entity_id(), draft.entity_id());
    assert_eq!(
        draft.read_with(&cx, |input, _| input.value()),
        "重连期间保留草稿"
    );
    assert_eq!(
        draft.read_with(&cx, |input, _| input.selected_range()),
        selection_before
    );
    assert_eq!(
        view.read_with(&cx, |view, _| view
            .current_projection()
            .unwrap()
            .queue
            .clone()),
        queue
    );
    assert_eq!(
        view.read_with(&cx, |view, _| view
            .current_projection()
            .unwrap()
            .items
            .len()),
        timeline_len
    );
    cx.update(|window, _| {
        let allow = window.find("approval-allow-call-1");
        assert_eq!(
            allow.disabled(),
            Some(true),
            "a stale decision must not be actionable"
        );
        assert!(
            allow.visible(),
            "the stale dock stays visible to explain why it cannot be decided"
        );
        assert!(window.find("approval-unavailable-call-1").visible());
    });

    for key in [session("two"), session("one")] {
        cx.update(|window, cx| {
            view.update(cx, |view, cx| view.open_session(key, window, cx));
        });
        settle(&mut cx);
    }
    assert!(intents.borrow().is_empty());
    assert_eq!(
        view.read_with(&cx, |view, _| view.current_projection().unwrap().connection),
        ConnectionState::Online
    );
    assert!(view.read_with(&cx, |view, _| {
        matches!(
            view.current_projection().unwrap().items[2],
            TimelineItem::Tool(ToolCallProjection {
                approval: ApprovalState::Stale,
                execution: ExecutionState::Unknown,
                ..
            })
        )
    }));
    cx.update(|window, cx| window.click("tool-call-1-summary", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            test_support::texts(window)
                .iter()
                .any(|text| { text.text().contains("Execution: Unknown · Not replayed") })
        );
    });
}

#[gpui_kit::test]
fn reconnect_snapshots_preserve_a_nonzero_reading_anchor(cx: &mut TestAppContext) {
    let mut initial = preview();
    let items = Rc::make_mut(&mut initial.sessions[0].items);
    *items = (0..24)
        .map(|index| TimelineItem::User {
            id: format!("history-{index}"),
            text: format!("历史消息 {index}").into(),
            attachments: Vec::new(),
        })
        .chain(items.iter().cloned())
        .collect();
    Rc::make_mut(&mut initial.sessions[0].turns)[0].start = 24;
    let mut reconnected = initial.clone();
    let (handle, view, _) = open_preview(cx, initial);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let timeline_scroller = scroller(&view, &cx);
    timeline_scroller.update(&mut cx, |state, cx| {
        assert!(state.scroll_to_item(12, cx));
    });
    cx.update(|window, cx| {
        window.scroll(
            "session-timeline-content",
            gpui_kit::ScrollDelta::Pixels(gpui_kit::point(px(0.), px(20.))),
            cx,
        );
    });
    settle(&mut cx);
    let before = timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top());
    assert!(before.item_ix > 0);
    assert!(before.offset_in_item > px(0.));

    reconnected.sessions[0].generation = 2;
    Rc::make_mut(&mut reconnected.sessions[0].items).insert(
        0,
        TimelineItem::User {
            id: "added-during-reconnect".to_owned(),
            text: "断线期间的新消息".into(),
            attachments: Vec::new(),
        },
    );
    Rc::make_mut(&mut reconnected.sessions[0].turns)[0].start += 1;
    let mut sliding = reconnected.clone();
    replace(&mut cx, &view, reconnected);

    assert_eq!(
        scroller(&view, &cx).entity_id(),
        timeline_scroller.entity_id()
    );
    let after = timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top());
    assert_eq!(after.item_ix, before.item_ix + 1);
    assert_eq!(after.offset_in_item, before.offset_in_item);

    sliding.sessions[0].generation = 3;
    let items = Rc::make_mut(&mut sliding.sessions[0].items);
    items.remove(0);
    items.push(TimelineItem::User {
        id: "appended-during-second-reconnect".to_owned(),
        text: "等量滑动窗口的新消息".into(),
        attachments: Vec::new(),
    });
    Rc::make_mut(&mut sliding.sessions[0].turns)[0].start -= 1;
    replace(&mut cx, &view, sliding);

    let slid = timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top());
    assert_eq!(slid.item_ix, after.item_ix - 1);
    assert_eq!(slid.offset_in_item, after.offset_in_item);
}

fn two_turn_preview() -> WorkbenchProjection {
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
    projection.sessions[0].active_turn = Some(ActiveTurn {
        number: 2,
        steps: 2,
    });
    projection.sessions[0].execution = ExecutionState::Running;
    projection
}

#[gpui_kit::test]
fn active_turn_card_groups_only_the_current_turn(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, two_turn_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, _| {
        let card = window.find("session-active-turn");
        assert!(card.visible());
        let card = card.bounds();
        let user2 = window.find("user-message-row-user-2").bounds();
        assert!(
            user2.origin.y >= card.origin.y - px(1.)
                && user2.origin.y + user2.size.height <= card.origin.y + card.size.height + px(1.),
            "the active Turn message is outside its card: {user2:?} vs {card:?}"
        );
        let user1 = window.find("user-message-row-user-1").bounds();
        assert!(
            user1.origin.y + user1.size.height <= card.origin.y + px(1.),
            "the completed Turn stays in the document flow: {user1:?} vs {card:?}"
        );
        let texts = test_support::texts(window);
        assert!(
            texts
                .iter()
                .any(|text| text.text().contains("Turn 2 · Process"))
        );
        assert!(
            texts
                .iter()
                .any(|text| text.text().contains("Working · 2 steps"))
        );
        assert!(window.try_find("turn-header-1").is_none());
    });
    assert_eq!(
        scroller(&view, &cx).read_with(&cx, |state, _| state.item_count()),
        4,
        "three history items plus the active Turn card"
    );

    let mut completed = two_turn_preview();
    completed.sessions[0].execution = ExecutionState::Succeeded;
    completed.sessions[0].active_turn = None;
    replace(&mut cx, &view, completed);
    cx.update(|window, _| {
        assert!(window.try_find("session-active-turn").is_none());
        assert!(window.find("turn-header-2").visible());
        assert!(window.try_find("turn-header-1").is_none());
        let texts = test_support::texts(window);
        assert!(texts.iter().any(|text| text.text().contains("Turn 2")));
    });
    assert_eq!(
        scroller(&view, &cx).read_with(&cx, |state, _| state.item_count()),
        6,
        "Turn 1 items plus the Turn 2 header and its items"
    );
}

#[gpui_kit::test]
fn reveal_scrolls_to_a_call_inside_a_tall_active_turn(cx: &mut TestAppContext) {
    let mut projection = pending_preview();
    let fillers = (0..30)
        .map(|index| TimelineItem::Model {
            id: format!("filler-{index}"),
            markdown: format!("过程输出 {index}").into(),
        })
        .collect::<Vec<_>>();
    Rc::make_mut(&mut projection.sessions[0].items).splice(2..2, fillers);
    Rc::make_mut(&mut projection.sessions[0].items).push(TimelineItem::Tool(ToolCallProjection {
        key: ToolCallKey::new(session("one"), "call-2"),
        title: "bash".into(),
        arguments: "pwd".into(),
        cwd: None,
        reason: None,
        execution: ExecutionState::NotExecuted,
        approval: ApprovalState::NotRequested,
        output: None,
    }));
    let trailing = (0..30)
        .map(|index| TimelineItem::Model {
            id: format!("trailing-{index}"),
            markdown: format!("后续输出 {index}").into(),
        })
        .collect::<Vec<_>>();
    Rc::make_mut(&mut projection.sessions[0].items).splice(33..33, trailing);
    projection.sessions[0].turns = Rc::new(vec![TurnSpan {
        number: 1,
        start: 0,
        len: 64,
    }]);
    let (handle, view, _) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let timeline_scroller = scroller(&view, &cx);
    timeline_scroller.update(&mut cx, |state, cx| state.scroll_to_item(0, cx));
    settle(&mut cx);
    cx.update(|window, _| {
        let timeline = window.find("session-timeline-region").bounds();
        let before = window
            .try_find("tool-call-1-summary")
            .is_some_and(|element| {
                let bounds = element.bounds();
                bounds.origin.y < timeline.origin.y + timeline.size.height
                    && bounds.origin.y + bounds.size.height > timeline.origin.y
            });
        assert!(!before, "the call must start outside the viewport");
    });
    cx.update(|window, cx| window.click("approval-source-call-1", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        let summary = window.find("tool-call-1-summary");
        assert!(summary.visible());
        let timeline = window.find("session-timeline-region").bounds();
        let summary = summary.bounds();
        assert!(
            summary.origin.y >= timeline.origin.y
                && summary.origin.y + summary.size.height
                    <= timeline.origin.y + timeline.size.height,
            "the revealed call stays outside the viewport: {summary:?} vs {timeline:?}"
        );
    });
}

#[gpui_kit::test]
fn prototype_shell_uses_centered_reading_and_composer_tracks(cx: &mut TestAppContext) {
    let (handle, _view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, _| {
        let navigation = window.find("session-navigation").bounds();
        let navigation_tree = window.find("session-navigation-tree").bounds();
        let main = window.find("session-main").bounds();
        let header = window.find("session-header").bounds();
        let timeline = window.find("session-timeline-content").bounds();
        let composer = window.find("session-composer-content").bounds();
        let composer_region = window.find("session-composer-region").bounds();
        assert_eq!(navigation.size.width, px(268.));
        assert!(
            navigation_tree.size.height > px(400.),
            "the native Tree needs a nonzero scrolling viewport: {navigation_tree:?}"
        );
        assert_eq!(window.find(2usize).selected(), Some(true));
        assert_eq!(header.size.height, px(86.));
        assert_eq!(timeline.size.width, px(800.));
        assert_eq!(composer.size.width, px(800.));
        assert_eq!(
            composer_region.origin.y + composer_region.size.height,
            main.origin.y + main.size.height,
            "the composer hugs the window bottom"
        );
        assert!(
            composer_region.size.height < px(192.),
            "the composer is content-sized, not the fixed idle reserve: {composer_region:?}"
        );
        for content in [timeline, composer] {
            let left = content.origin.x - main.origin.x;
            let right = main.origin.x + main.size.width - content.origin.x - content.size.width;
            assert_eq!(
                left, right,
                "content must be centered: {content:?} vs {main:?}"
            );
        }
    });
}

#[gpui_kit::test]
fn user_messages_have_no_author_label_and_use_locatable_bubbles(cx: &mut TestAppContext) {
    let long_message =
        "请检查这个文件并保留现有行为，确保长中文内容能够在用户气泡中自然换行。".repeat(6);
    let mut projection = preview();
    let TimelineItem::User { text, .. } = &mut Rc::make_mut(&mut projection.sessions[0].items)[0]
    else {
        panic!("user fixture");
    };
    *text = long_message.clone().into();
    let (handle, _view, _) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, _| {
        let bubble = window.find("user-message-user-1");
        assert!(bubble.visible());
        let bubble = bubble.bounds();
        let row = window.find("user-message-row-user-1").bounds();
        let timeline = window.find("session-timeline-region").bounds();
        assert!(
            bubble.size.width <= timeline.size.width * 0.8 + px(1.),
            "bubble exceeds 80% of the Timeline: {bubble:?} vs {timeline:?}"
        );
        let bubble_right = bubble.origin.x + bubble.size.width;
        let row_right = row.origin.x + row.size.width;
        assert!(
            bubble_right >= row_right - px(1.) && bubble_right <= row_right + px(1.),
            "bubble is not aligned to the row's right edge: {bubble:?} vs {row:?}"
        );
        assert!(
            bubble.size.height > px(50.),
            "long Chinese text did not wrap: {bubble:?}"
        );
        let painted = test_support::texts(window);
        assert!(
            painted
                .iter()
                .any(|text| text.text().contains(long_message.as_str()))
        );
        assert!(!painted.iter().any(|text| text.text() == "You"));
    });
}

#[gpui_kit::test]
fn approval_dock_stays_visible_while_the_queue_scrolls(cx: &mut TestAppContext) {
    let mut projection = queued_preview();
    projection.sessions[0].queue = (0..12)
        .map(|index| QueueItemProjection {
            id: format!("q{index}"),
            text: format!("排队消息 {index}"),
            has_attachments: false,
            attachment_count: 0,
        })
        .collect();
    let (handle, view, intents) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let scroll = view
        .read_with(&cx, |view, cx| {
            view.composer
                .as_ref()
                .expect("Composer")
                .read(cx)
                .queue_scroll()
                .cloned()
        })
        .expect("tracked queue scroll region");
    let (dock_before, card_before) = cx.update(|window, _| {
        assert!(
            scroll.max_offset().y > px(0.),
            "the queue fixture must overflow the independent queue scroll region"
        );
        assert!(window.find("approval-allow-call-1").visible());
        assert!(window.find("composer-card").visible());
        let queue_bounds = window.find("session-queue").bounds();
        let card_bounds = window.find("composer-card").bounds();
        assert!(
            card_bounds.origin.y > queue_bounds.bottom(),
            "ADR 0017 requires spacing gap between queue section and pinned composer card: {queue_bounds:?} vs {card_bounds:?}"
        );
        (window.find("approval-dock-call-1").bounds(), card_bounds)
    });
    scroll.set_offset(gpui_kit::point(px(0.), px(-200.)));
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(
            scroll.offset().y < px(0.),
            "the queue list must scroll independently"
        );
        let dock = window.find("approval-dock-call-1").bounds();
        let card = window.find("composer-card").bounds();
        assert_eq!(
            dock.origin.y, dock_before.origin.y,
            "the decision dock must not scroll with the queue"
        );
        assert_eq!(
            card.origin.y, card_before.origin.y,
            "the composer input card must stay pinned while the queue scrolls"
        );
        assert!(window.find("approval-allow-call-1").visible());
        assert!(window.find("composer-submit").visible());
        assert_ne!(window.find("approval-allow-call-1").disabled(), Some(true));
        window.click("approval-allow-call-1", cx);
    });
    settle(&mut cx);
    assert_eq!(intents.borrow().len(), 1);
}

#[gpui_kit::test]
fn approval_dock_bounds_spine_holds(cx: &mut TestAppContext) {
    let (handle, _view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, _| {
        let dock = window.find("approval-dock-call-1").bounds();
        let elements = window.within("approval-dock-call-1").elements();
        let labels: Vec<_> = elements
            .iter()
            .filter(|element| element.role() == Some(Role::Label))
            .collect();
        assert!(
            labels.len() >= 4,
            "heading, arguments, working directory, and reason labels: {labels:?}"
        );
        let left = labels[0].bounds().origin.x;
        for label in &labels {
            assert_eq!(
                label.bounds().origin.x,
                left,
                "dock text must share one left spine: {label:?}"
            );
        }
        let buttons: Vec<_> = elements
            .iter()
            .filter(|element| element.role() == Some(Role::Button))
            .collect();
        assert_eq!(
            buttons.len(),
            3,
            "reject, allow, and source actions: {buttons:?}"
        );
        let right = buttons
            .iter()
            .map(|button| button.bounds().right())
            .max()
            .expect("dock actions");
        assert!(
            (right - dock.right()).abs() <= px(1.),
            "dock actions must end on the dock edge: {right:?} vs {:?}",
            dock.right()
        );
    });
}

#[gpui_kit::test]
fn approval_dock_meets_the_minimum_hit_target(cx: &mut TestAppContext) {
    let (handle, _view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, _| {
        let buttons: Vec<_> = window
            .within("approval-dock-call-1")
            .elements()
            .into_iter()
            .filter(|element| element.role() == Some(Role::Button))
            .collect();
        assert_eq!(buttons.len(), 3);
        for button in buttons {
            let size = button.bounds().size;
            assert!(
                size.width >= px(24.) && size.height >= px(24.),
                "dock action is smaller than 24x24: {button:?}"
            );
        }
    });
}

#[gpui_kit::test]
fn approval_dock_fits_the_minimum_window(cx: &mut TestAppContext) {
    let (handle, _view, _) = open_preview_at(cx, pending_preview(), 1120., 760.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, _| {
        let dock = window.find("approval-dock-call-1").bounds();
        assert!(dock.right() <= px(1120.), "dock overflows: {dock:?}");
        assert!(dock.bottom() <= px(760.), "dock is cut off: {dock:?}");
        let allow = window.find("approval-allow-call-1");
        assert!(allow.visible());
        assert!(allow.bounds().right() <= px(1120.));
        assert!(allow.bounds().bottom() <= px(760.));
    });
}

#[gpui_kit::test]
fn approval_dock_survives_text_scale(cx: &mut TestAppContext) {
    for text_scale in [1.25, 1.5] {
        let (handle, _view, _) = open_preview_scaled(cx, pending_preview(), text_scale);
        let mut cx = visual(handle, cx);
        settle(&mut cx);
        cx.update(|window, _| {
            let dock = window.find("approval-dock-call-1").bounds();
            assert!(dock.right() <= px(1100.), "dock overflows: {dock:?}");
            assert!(dock.bottom() <= px(720.), "dock is cut off: {dock:?}");
            let allow = window.find("approval-allow-call-1");
            assert!(allow.visible());
            assert!(allow.bounds().right() <= px(1100.));
            assert!(allow.bounds().bottom() <= px(720.));
            let header = window.find("session-header").bounds();
            assert_eq!(
                header.size.height,
                px(86. * text_scale),
                "{text_scale}x header height"
            );
            let connection = window.find("session-connection").bounds();
            assert!(
                connection.origin.y >= header.origin.y,
                "{text_scale}x: connection status starts above the header: {connection:?} vs {header:?}"
            );
            assert!(
                connection.bottom() <= header.bottom(),
                "{text_scale}x: connection status escapes the header: {connection:?} vs {header:?}"
            );
            let timeline = window.find("session-timeline-content").bounds();
            assert!(
                timeline.origin.y >= header.bottom() - px(1.),
                "{text_scale}x: timeline starts under the header: {timeline:?} vs {header:?}"
            );
            let elements = window.within("approval-dock-call-1").elements();
            let rects: Vec<_> = elements
                .iter()
                .filter(|element| matches!(element.role(), Some(Role::Label | Role::Button)))
                .map(gpui_kit::test::ElementSnapshot::bounds)
                .collect();
            for (index, left) in rects.iter().enumerate() {
                for right in rects.iter().skip(index + 1) {
                    let overlap = left.origin.x < right.right()
                        && right.origin.x < left.right()
                        && left.origin.y < right.bottom()
                        && right.origin.y < left.bottom();
                    assert!(
                        !overlap,
                        "text at {text_scale}x overlaps: {left:?} vs {right:?}"
                    );
                }
            }
        });
    }
}

#[gpui_kit::test]
fn approval_dock_precedes_the_editor_and_stays_outside_the_tool_card(cx: &mut TestAppContext) {
    let (handle, _view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("approval-allow-call-1").visible());
        assert_ne!(window.find("approval-allow-call-1").disabled(), Some(true));
        assert!(window.find("approval-reject-call-1").visible());
        for button in ["approval-allow-call-1", "approval-reject-call-1"] {
            assert!(
                window
                    .within("approval-dock-call-1")
                    .try_find(button)
                    .is_some(),
                "{button} must be inside the decision dock"
            );
        }
        let dock = window.find("approval-dock-call-1").bounds();
        let composer_region = window.find("session-composer-region").bounds();
        let editor = window.find("composer-editor").bounds();
        let toolbar = window.find("composer-toolbar").bounds();
        assert_eq!(
            composer_region.origin.y + composer_region.size.height,
            window.find("session-main").bounds().origin.y
                + window.find("session-main").bounds().size.height,
            "the composer hugs the window bottom"
        );
        assert!(
            composer_region.size.height < px(320.),
            "the composer is content-sized, not the fixed approval reserve: {composer_region:?}"
        );
        assert!(
            dock.origin.y + dock.size.height <= editor.origin.y + px(1.),
            "decision dock must be above the editor: {dock:?} vs {editor:?}"
        );
        assert!(
            editor.origin.y + editor.size.height <= toolbar.origin.y + px(1.),
            "the editor must precede its toolbar inside the Composer card: {editor:?} vs {toolbar:?}"
        );
        for element in ["composer-editor", "composer-toolbar"] {
            assert!(
                window.within("composer-card").try_find(element).is_some(),
                "{element} must stay inside the Composer card"
            );
        }
        assert!(
            window
                .within("session-composer-region")
                .try_find("approval-allow-call-1")
                .is_some()
        );
        for button in ["approval-allow-call-1", "approval-reject-call-1"] {
            assert!(window.within("tool-call-call-1").try_find(button).is_none());
        }
        for element in [
            "approval-source-call-1",
            "approval-cwd-call-1",
            "approval-reason-call-1",
        ] {
            let element = window.find(element);
            assert!(element.visible(), "approval detail is not visible: {element:?}");
        }
        let painted = test_support::texts(window);
        for expected in [
            "Approval for this tool call",
            "read_file",
            "/workspace/a/long/path.rs",
            "Working directory /workspace",
            "Verify the current Host snapshot before accepting changes.",
        ] {
            assert!(
                painted.iter().any(|text| text.text().contains(expected)),
                "missing approval content {expected:?}: {painted:?}"
            );
        }
        for unexpected in ["Not executed", "Approval pending"] {
            assert!(
                !painted.iter().any(|text| text.text().contains(unexpected)),
                "pending approval must reuse the ordinary tool summary: {painted:?}"
            );
        }
    });
    let dock_before = cx.update(|window, _| window.find("approval-dock-call-1").bounds());
    cx.update(|window, cx| window.click("approval-source-call-1", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        let dock = window.find("approval-dock-call-1").bounds();
        assert_eq!(
            dock.origin.y, dock_before.origin.y,
            "revealing the source must not move the decision dock"
        );
        assert!(window.find("approval-allow-call-1").visible());
        let summary = window.find("tool-call-1-summary");
        assert!(summary.visible());
        assert_eq!(summary.expanded(), Some(true));
        assert_eq!(summary.focused(), Some(true));
    });
}

#[gpui_kit::test]
fn approval_source_reveals_offscreen_tool_and_restores_its_logical_focus(cx: &mut TestAppContext) {
    let mut projection = pending_preview();
    let history = (0..30)
        .map(|index| TimelineItem::User {
            id: format!("history-{index}"),
            text: format!("历史消息 {index}").into(),
            attachments: Vec::new(),
        })
        .collect::<Vec<_>>();
    Rc::make_mut(&mut projection.sessions[0].items).splice(0..0, history);
    projection.sessions[0].turns = Rc::new(vec![TurnSpan {
        number: 1,
        start: 30,
        len: 3,
    }]);
    let (handle, view, _) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let timeline_scroller = scroller(&view, &cx);
    timeline_scroller.update(&mut cx, |state, cx| state.scroll_to_item(0, cx));
    settle(&mut cx);
    let before = timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top());
    cx.update(|window, cx| {
        assert!(
            window.try_find("tool-call-1-summary").is_none(),
            "the regression fixture must start with the ToolCall offscreen"
        );
        window.click("approval-source-call-1", cx);
    });
    settle(&mut cx);
    let after = scroller(&view, &cx).read_with(&cx, |state, _| state.logical_scroll_top());
    assert_ne!(after.item_ix, before.item_ix);
    let expected =
        FocusAnchor::new(MainView::Session(session("one")), Region::Timeline).with_item("call-1");
    assert_eq!(
        view.read_with(&cx, |view, _| view
            .controller
            .as_ref()
            .unwrap()
            .navigation
            .focus()
            .clone()),
        expected
    );
    cx.update(|window, cx| {
        let summary = window.find("tool-call-1-summary");
        assert!(summary.visible());
        assert_eq!(summary.expanded(), Some(true));
        assert_eq!(summary.focused(), Some(true));
        window.click("theme-toggle", cx);
    });
    settle(&mut cx);
    assert_eq!(
        view.read_with(&cx, |view, _| view
            .controller
            .as_ref()
            .unwrap()
            .navigation
            .focus()
            .clone()),
        expected
    );
    cx.update(|window, _| {
        assert_eq!(window.find("tool-call-1-summary").focused(), Some(true));
    });
}

#[gpui_kit::test]
fn approval_source_link_is_offered_only_in_pending_and_stale(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("approval-source-call-1").is_some(),
            "a pending approval can still reveal its source call"
        );
    });

    let mut stale = pending_preview();
    let TimelineItem::Tool(call) = &mut Rc::make_mut(&mut stale.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    call.approval = ApprovalState::Stale;
    replace(&mut cx, &view, stale);
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("approval-source-call-1").is_some(),
            "an expired approval stays inspectable"
        );
    });

    let mut offline = pending_preview();
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("approval-source-call-1").is_none(),
            "offline hides the source action instead of mixing it with disabled decisions"
        );
        assert_eq!(window.find("approval-allow-call-1").disabled(), Some(true));
        let painted = test_support::texts(window);
        assert!(
            painted
                .iter()
                .any(|text| text.text().contains("Notice: The Host is offline")),
            "the offline dock must still explain why it cannot decide: {painted:?}"
        );
    });

    let mut submitting = pending_preview();
    let TimelineItem::Tool(call) = &mut Rc::make_mut(&mut submitting.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    call.approval = ApprovalState::Submitting;
    replace(&mut cx, &view, submitting);
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("approval-source-call-1").is_none(),
            "a submitted decision hides the source action with the rest of the decision row"
        );
    });
}

#[test]
fn startup_diagnostics_bound_large_remote_errors_at_a_utf8_boundary() {
    let error = LocalSessionError::Client {
        operation: "project/open",
        source: Box::new(metis::client::ClientError::Remote {
            code: "remote".to_owned(),
            message: "界".repeat(STATUS_NOTICE_BYTES),
            details: serde_json::Value::Null,
        }),
    };
    let notice = bounded_status(format!("Local Host startup failed: {error}"));
    assert!(notice.len() <= STATUS_NOTICE_BYTES + '…'.len_utf8());
    assert!(notice.as_str().ends_with('…'));
}

#[gpui_kit::test]
fn host_notices_are_visible_without_accumulating_stale_feedback(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    let composer = view.read_with(&cx, |view, _| {
        view.composer.clone().expect("preview Composer")
    });
    cx.update(|_, cx| {
        composer.update(cx, |composer, cx| {
            composer.show_notices(
                &[
                    "first Host failure".to_owned(),
                    "second Host failure".to_owned(),
                ],
                cx,
            );
        });
    });
    settle(&mut cx);
    assert_eq!(
        composer.read_with(&cx, |composer, _| composer.feedback()),
        Some("first Host failure\nsecond Host failure".to_owned())
    );
    cx.update(|window, _| {
        let painted = test_support::texts(window);
        assert!(
            painted
                .iter()
                .any(|text| text.text().contains("first Host failure")),
            "{painted:?}"
        );
        assert!(
            painted
                .iter()
                .any(|text| text.text().contains("second Host failure"))
        );
    });

    cx.update(|_, cx| {
        composer.update(cx, |composer, cx| {
            composer.show_notices(&["replacement Host failure".to_owned()], cx);
        });
    });
    settle(&mut cx);
    cx.update(|window, _| {
        let painted = test_support::texts(window);
        assert!(
            painted
                .iter()
                .any(|text| text.text().contains("replacement Host failure"))
        );
        assert!(
            !painted
                .iter()
                .any(|text| text.text().contains("first Host failure"))
        );
    });
}

#[gpui_kit::test]
fn session_approval_intent_updates_the_same_tool_card_without_an_execution_card(
    cx: &mut TestAppContext,
) {
    let (handle, view, intents) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let item_count = view.read_with(&cx, |view, _| {
        view.current_projection().unwrap().items.len()
    });
    let before_rows = scroller(&view, &cx).read_with(&cx, |state, _| state.item_count());
    cx.update(|window, cx| window.click("approval-allow-call-1", cx));
    settle(&mut cx);
    assert_eq!(
        scroller(&view, &cx).read_with(&cx, |state, _| state.item_count()),
        before_rows,
        "a decision must not add or remove Timeline rows"
    );
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::Approval {
            call: ToolCallKey::new(session("one"), "call-1"),
            decision: ApprovalDecision::AllowOnce,
            generation: 1,
        }]
    );
    assert!(
        matches!(
            view.read_with(&cx, |view, _| view.current_projection().unwrap().items[2]
                .clone()),
            TimelineItem::Tool(ToolCallProjection {
                approval: ApprovalState::Pending,
                ..
            })
        ),
        "an intent must not become a local approval fact"
    );

    let mut submitting = pending_preview();
    let TimelineItem::Tool(call) = &mut Rc::make_mut(&mut submitting.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    call.approval = ApprovalState::Submitting;
    replace(&mut cx, &view, submitting);
    cx.update(|window, _| {
        assert_eq!(window.find("approval-allow-call-1").disabled(), Some(true));
        assert_eq!(window.find("approval-reject-call-1").disabled(), Some(true));
        assert!(
            test_support::texts(window)
                .iter()
                .any(|text| text.text().contains("Submitting")),
            "Submitting must remain visible while both decisions are disabled"
        );
    });

    let mut offline = pending_preview();
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    cx.update(|window, _| {
        assert_eq!(window.find("approval-allow-call-1").disabled(), Some(true));
        assert_eq!(window.find("approval-reject-call-1").disabled(), Some(true));
    });

    replace(&mut cx, &view, decided_preview());
    assert_eq!(
        view.read_with(&cx, |view, _| view
            .current_projection()
            .unwrap()
            .items
            .len()),
        item_count
    );
    cx.update(|window, cx| {
        assert_eq!(window.find_all("tool-call-1-summary").len(), 1);
        assert!(window.try_find("approval-allow-call-1").is_none());
        window.click("tool-call-1-summary", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        let painted = test_support::texts(window);
        assert!(painted.iter().any(|text| {
            text.text()
                .contains("Host output arrives on the original call.")
        }));
        assert!(
            !painted
                .iter()
                .any(|text| text.text().contains("Allowed once")),
            "the decision must not create an approval note: {painted:?}"
        );
        assert_eq!(
            painted
                .iter()
                .filter(|text| text.text().contains("Arguments"))
                .count(),
            1,
            "the decided call keeps its context on the same card: {painted:?}"
        );
    });
}

#[gpui_kit::test]
fn card_states_carry_distinct_text(cx: &mut TestAppContext) {
    let cases = [
        ("pending", pending_preview(), "Waiting for approval"),
        ("decided", decided_preview(), "Approved · running"),
        ("stale", stale_preview(), "Approval expired"),
        (
            "offline",
            offline_preview(),
            "Offline · decisions unavailable",
        ),
    ];
    let (handle, view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    let mut seen = BTreeSet::new();
    for (name, projection, expected) in cases {
        replace(&mut cx, &view, projection);
        settle(&mut cx);
        cx.update(|window, _| {
            let status = test_support::texts(window)
                .into_iter()
                .find(|text| {
                    text.path()
                        .iter()
                        .any(|id| format!("{id:?}").contains("tool-status-call-1"))
                })
                .unwrap_or_else(|| panic!("{name}: the card status is painted"));
            assert_eq!(status.text(), expected, "{name}: status text");
            assert!(
                seen.insert(status.text().to_owned()),
                "{name}: the card repeats a state already shown"
            );
        });
    }
}

#[gpui_kit::test]
fn card_keeps_the_record_in_every_state(cx: &mut TestAppContext) {
    let cases = [
        ("pending", pending_preview()),
        ("decided", decided_preview()),
        ("stale", stale_preview()),
        ("offline", offline_preview()),
    ];
    let (handle, view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    cx.update(|_, cx| {
        view.update(cx, |view, cx| view.set_design_open_tools(true, cx));
    });
    settle(&mut cx);
    for (name, projection) in cases {
        replace(&mut cx, &view, projection);
        settle(&mut cx);
        cx.update(|window, _| {
            let painted: Vec<String> = test_support::texts(window)
                .into_iter()
                .map(|text| text.text().to_owned())
                .collect();
            for label in ["Arguments", "Working directory", "Reason", "Output"] {
                assert!(
                    painted.iter().any(|text| text.contains(label)),
                    "{name}: the card keeps {label}: {painted:?}"
                );
            }
        });
    }
}

#[gpui_kit::test]
fn decided_approval_restores_the_original_tool_summary_focus(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);
    cx.update(|window, _| {
        assert_eq!(window.find("approval-dock-call-1").focused(), Some(true));
    });

    replace(&mut cx, &view, decided_preview());
    cx.update(|window, _| {
        assert_eq!(window.find("tool-call-1-summary").focused(), Some(true));
    });
}

#[gpui_kit::test]
fn decided_approval_restores_tool_summary_from_decision_button_focus(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);
    set_draft(&mut cx, &view, "keep this draft", 2..7);
    cx.update(|window, cx| {
        for _ in 0..8 {
            window.press("shift-tab", cx);
            if window.find("approval-allow-call-1").focused() == Some(true)
                || window.find("approval-reject-call-1").focused() == Some(true)
            {
                break;
            }
        }
        assert!(
            window.find("approval-allow-call-1").focused() == Some(true)
                || window.find("approval-reject-call-1").focused() == Some(true),
            "keyboard focus did not reach a decision button"
        );
    });
    settle(&mut cx);
    let saved = view.read_with(&cx, |view, _| {
        view.controller.as_ref().unwrap().navigation.focus().clone()
    });
    assert_eq!(saved.region, Region::Approval, "saved focus: {saved:?}");

    replace(&mut cx, &view, decided_preview());
    cx.update(|window, _| {
        assert_eq!(window.find("tool-call-1-summary").focused(), Some(true));
    });
}

#[gpui_kit::test]
fn decided_approval_preserves_a_focused_draft_and_its_selection(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);
    set_draft(&mut cx, &view, "keep this draft", 2..7);
    let input = input(&view, &cx);
    let saved = view.read_with(&cx, |view, _| {
        view.controller.as_ref().unwrap().navigation.focus().clone()
    });
    assert_eq!(saved.region, Region::Composer, "saved focus: {saved:?}");

    replace(&mut cx, &view, decided_preview());
    assert_eq!(
        input.read_with(&cx, |input, _| input.value()),
        "keep this draft"
    );
    assert_eq!(
        input.read_with(&cx, |input, _| input.selected_range()),
        2..7
    );
    cx.update(|window, cx| {
        assert!(input.read(cx).focus_handle(cx).is_focused(window));
    });
}

#[gpui_kit::test]
fn session_menu_keyboard_maps_checked_submenus_and_model_default_effort(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .unwrap();
    let focus = composer.read_with(&cx, super::composer::Composer::menu_focus);
    cx.update(|window, cx| {
        window.focus(&focus, cx);
        window.render_frame(cx);
        assert_eq!(window.find("model-effort").focused(), Some(true));
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        menu.press("down", cx);
        menu.press("left", cx);
        window.render_frame(cx);
        let submenu = window.within("submenu");
        assert_eq!(submenu.find(0usize).label(), Some("Provider"));
        assert_eq!(submenu.find(1usize).checked(), Some(true));
        assert_eq!(submenu.find(2usize).checked(), Some(false));
        window.press("down", cx);
        window.press("enter", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(window.find("model-effort").label(), Some("Model B + High"));
        assert_eq!(window.find("model-effort").focused(), Some(true));
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        menu.press("down", cx);
        menu.press("down", cx);
        menu.press("left", cx);
        window.render_frame(cx);
        let submenu = window.within("submenu");
        assert_eq!(submenu.find(0usize).checked(), Some(false));
        assert_eq!(submenu.find(1usize).checked(), Some(true));
        window.press("enter", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert_eq!(window.find("model-effort").label(), Some("Model B + Low"));
        assert!(window.try_find("popup-menu").is_none());
    });
    set_draft(&mut cx, &view, "model intent", 0..4);
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[
            SessionIntent::SelectModel {
                session: session("one"),
                generation: 1,
                selection: selection("model-b", Some("High")),
            },
            SessionIntent::SelectModel {
                session: session("one"),
                generation: 1,
                selection: selection("model-b", Some("Low")),
            },
            SessionIntent::Send {
                session: session("one"),
                generation: 1,
                request_id: "metis:test-device:1".to_owned(),
                text: "model intent".to_owned(),
                mode: PromptMode::Queue,
            },
        ]
    );
}

#[gpui_kit::test]
fn session_theme_switch_preserves_draft_selection_scroll_focus_and_entities(
    cx: &mut TestAppContext,
) {
    let mut projection = preview();
    let extra = (0..24)
        .map(|index| TimelineItem::User {
            id: format!("history-{index}"),
            text: format!("历史消息 {index} · a long reading row").into(),
            attachments: Vec::new(),
        })
        .collect::<Vec<_>>();
    Rc::make_mut(&mut projection.sessions[0].items).splice(0..0, extra);
    projection.sessions[0].turns = Rc::new(vec![TurnSpan {
        number: 1,
        start: 24,
        len: 3,
    }]);
    let (handle, view, _) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    set_draft(&mut cx, &view, "draft selection", 2..8);
    let input = input(&view, &cx);
    let scroller = scroller(&view, &cx);
    scroller.update(&mut cx, |scroller, cx| {
        scroller.scroll_to_item(5, cx);
    });
    settle(&mut cx);
    let input_id = input.entity_id();
    let scroller_id = scroller.entity_id();
    let before_scroll = scroller.read_with(&cx, |scroller, _| scroller.logical_scroll_top());
    let before_focus = view.read_with(&cx, |view, _| {
        view.controller
            .as_ref()
            .unwrap()
            .focus
            .shell_anchor()
            .clone()
    });
    let before_view = view.read_with(&cx, |view, _| {
        view.controller
            .as_ref()
            .unwrap()
            .navigation
            .current_view()
            .clone()
    });
    cx.update(|window, cx| window.click("theme-toggle", cx));
    settle(&mut cx);

    cx.update(|_, cx| assert_eq!(Theme::global(cx).mode, ThemeMode::Dark));
    assert_eq!(input.entity_id(), input_id);
    assert_eq!(scroller.entity_id(), scroller_id);
    assert_eq!(
        input.read_with(&cx, |input, _| input.value()),
        "draft selection"
    );
    assert_eq!(
        input.read_with(&cx, |input, _| input.selected_range()),
        2..8
    );
    assert_eq!(
        scroller.read_with(&cx, |scroller, _| scroller.logical_scroll_top().item_ix),
        before_scroll.item_ix
    );
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.controller
                .as_ref()
                .unwrap()
                .focus
                .shell_anchor()
                .clone()
        }),
        before_focus
    );
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.controller
                .as_ref()
                .unwrap()
                .navigation
                .current_view()
                .clone()
        }),
        before_view
    );
    cx.update(|window, cx| {
        assert!(input.read(cx).focus_handle(cx).is_focused(window));
    });
}

#[gpui_kit::test]
fn session_switch_restores_each_sessions_draft_selection_and_input_entity(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    set_draft(&mut cx, &view, "first draft", 1..5);
    let first_input = input(&view, &cx);
    let first_id = first_input.entity_id();
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
    });
    settle(&mut cx);
    set_draft(&mut cx, &view, "second draft", 0..3);
    let second_id = input(&view, &cx).entity_id();
    assert_ne!(first_id, second_id);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("one"), window, cx));
    });
    settle(&mut cx);
    let restored = input(&view, &cx);
    assert_eq!(restored.entity_id(), first_id);
    assert_eq!(
        restored.read_with(&cx, |input, _| input.value()),
        "first draft"
    );
    assert_eq!(
        restored.read_with(&cx, |input, _| input.selected_range()),
        1..5
    );
}

#[gpui_kit::test]
fn native_navigation_reveal_and_refresh_preserve_manual_collapse(cx: &mut TestAppContext) {
    let mut projection = preview();
    let mut deployment = session_projection("deployment");
    rehome(&mut deployment, "atlas", "main");
    let mut review = session_projection("review");
    rehome(&mut review, "atlas", "review");
    let review_key = review.key.clone();
    projection.sessions.extend([deployment, review]);
    let review_id = session_id(&review_key);
    let atlas_id = logical_id("project", &["host", "atlas"]);

    let (handle, view, _) = open_preview(cx, projection.clone());
    let mut cx = visual(handle, cx);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.open_session(review_key, window, cx);
        });
    });
    settle(&mut cx);

    let tree = view.read_with(&cx, |view, cx| view.navigation.read(cx).tree_state(cx));
    let review_item = TreeItem::new(review_id.clone(), "");
    let atlas_item = TreeItem::new(atlas_id.clone(), "");
    tree.read_with(&cx, |tree, _| {
        assert!(tree.index_of(&review_item.id).is_some());
        assert_eq!(
            tree.selected_item().map(|item| item.id.to_string()),
            Some(review_id)
        );
    });

    cx.update(|window, cx| {
        tree.update(cx, |tree, cx| {
            tree.set_selected_item(Some(&atlas_item), cx);
            tree.focus(window, cx);
        });
        window.dispatch_action(
            Box::new(gpui_kit::base::actions::Confirm { secondary: false }),
            cx,
        );
    });
    settle(&mut cx);
    tree.read_with(&cx, |tree, _| {
        assert!(tree.index_of(&review_item.id).is_none());
        let atlas = tree
            .entry(
                tree.index_of(&atlas_item.id)
                    .expect("visible atlas Project"),
            )
            .expect("atlas entry");
        assert!(!atlas.is_expanded());
    });

    replace(&mut cx, &view, projection);
    tree.read_with(&cx, |tree, _| {
        assert!(
            tree.index_of(&review_item.id).is_none(),
            "a background refresh must not reopen the manually collapsed Project"
        );
        let atlas = tree
            .entry(
                tree.index_of(&atlas_item.id)
                    .expect("visible atlas Project"),
            )
            .expect("atlas entry");
        assert!(!atlas.is_expanded());
    });
}

fn host_filter_projection() -> WorkbenchProjection {
    let mut projection = preview();
    let mut remote = session_projection("remote");
    rehome_on_host(&mut remote, "build", "metis-host", "release");
    projection.sessions.push(remote);
    projection
}

#[gpui_kit::test]
fn host_filter_preserves_current_session_and_visible_expansion_state(cx: &mut TestAppContext) {
    let local_session_id = session_id(&session("one"));
    let local_item = TreeItem::new(local_session_id.clone(), "");
    let remote_project = TreeItem::new(logical_id("project", &["build", "metis-host"]), "");
    let (handle, view, _) = open_preview(cx, host_filter_projection());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let filter = view.read_with(&cx, |view, cx| view.navigation.read(cx).filter_focus());
    let tree = view.read_with(&cx, |view, cx| view.navigation.read(cx).tree_state(cx));

    cx.update(|window, cx| {
        window.activate_window();
        window.focus(&filter, cx);
        window.render_frame(cx);
        assert_eq!(window.find("host-filter").label(), Some("All Hosts"));
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).checked(), Some(true));
        assert_eq!(menu.find(1usize).checked(), Some(false));
        menu.press("down", cx);
        menu.press("down", cx);
        window.press("enter", cx);
    });
    settle(&mut cx);

    cx.update(|window, _| {
        assert_eq!(window.find("host-filter").label(), Some("build"));
        assert_eq!(window.find("host-filter").focused(), Some(true));
    });
    tree.read_with(&cx, |tree, _| {
        assert!(tree.index_of(&local_item.id).is_none());
        assert!(tree.index_of(&remote_project.id).is_some());
        assert!(tree.selected_item().is_none());
    });
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.current_projection().map(|session| session.key.clone())
        }),
        Some(session("one")),
        "filtering navigation must not switch the main Session"
    );

    cx.update(|window, cx| {
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).checked(), Some(false));
        assert_eq!(menu.find(1usize).checked(), Some(true));
        menu.press("down", cx);
        window.press("enter", cx);
    });
    settle(&mut cx);

    cx.update(|window, _| {
        assert_eq!(window.find("host-filter").label(), Some("All Hosts"));
        assert_eq!(window.find("host-filter").focused(), Some(true));
    });
    tree.read_with(&cx, |tree, _| {
        assert!(
            tree.index_of(&local_item.id).is_some(),
            "the original Project stays expanded while its Host is filtered out"
        );
        assert!(tree.index_of(&remote_project.id).is_some());
        assert_eq!(
            tree.selected_item().map(|item| item.id.to_string()),
            Some(local_session_id)
        );
    });
}

#[gpui_kit::test]
fn host_filter_focus_survives_refresh_and_close_clears_overlay(cx: &mut TestAppContext) {
    let projection = host_filter_projection();
    let (handle, view, _) = open_preview(cx, projection.clone());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let filter = view.read_with(&cx, |view, cx| view.navigation.read(cx).filter_focus());

    cx.update(|window, cx| {
        window.activate_window();
        window.focus(&filter, cx);
        window.render_frame(cx);
    });
    settle(&mut cx);
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.controller
                .as_ref()
                .expect("controller")
                .focus
                .current()
                .anchor
                .item_id
        }),
        Some("host-filter".to_owned()),
        "native focus must first be recorded in the logical focus model"
    );
    replace(&mut cx, &view, projection.clone());
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            window.find("host-filter").focused(),
            Some(true),
            "focus alone must survive a background projection refresh"
        );
        window.press("enter", cx);
    });

    replace(&mut cx, &view, projection);
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(
            window.try_find("popup-menu").is_some(),
            "a background refresh must not dismiss the open Host menu"
        );
        assert_ne!(
            window.find("host-filter").focused(),
            Some(true),
            "a background refresh must not move focus behind the open menu"
        );
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.controller
                .as_ref()
                .expect("controller")
                .focus
                .overlay_depth()
        }),
        0,
        "closing the native menu must also close its logical overlay"
    );
    cx.update(|window, _| {
        assert_eq!(window.find("host-filter").focused(), Some(true));
    });
}

#[gpui_kit::test]
fn host_filter_closes_stale_menu_when_hosts_change(cx: &mut TestAppContext) {
    let mut projection = host_filter_projection();
    let (handle, view, _) = open_preview(cx, projection.clone());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    choose_host_filter(&mut cx, &view, 1);
    cx.update(|window, cx| window.press("enter", cx));
    settle(&mut cx);

    projection
        .sessions
        .retain(|session| session.key.worktree.project.host_id == "host");
    replace(&mut cx, &view, projection);
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(
            window.try_find("popup-menu").is_none(),
            "a changed Host set must dismiss the stale menu"
        );
        assert_eq!(window.find("host-filter").label(), Some("All Hosts"));
        assert_eq!(window.find("host-filter").focused(), Some(true));
        window.press("enter", cx);
        let menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).label(), Some("All Hosts"));
        assert_eq!(menu.find(0usize).checked(), Some(true));
        assert_eq!(menu.find(1usize).label(), Some("host"));
        assert_eq!(menu.find(1usize).checked(), Some(false));
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.controller
                .as_ref()
                .expect("controller")
                .focus
                .overlay_depth()
        }),
        0,
        "the refreshed menu must still close its logical overlay"
    );
}

#[gpui_kit::test]
fn host_filter_closes_before_empty_state_takes_focus(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, host_filter_projection());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let filter = view.read_with(&cx, |view, cx| view.navigation.read(cx).filter_focus());
    let header_focus = view.read_with(&cx, |view, _| view.header_focus.clone());
    cx.update(|window, cx| {
        window.activate_window();
        window.focus(&filter, cx);
        window.render_frame(cx);
        window.press("enter", cx);
    });
    settle(&mut cx);

    replace(&mut cx, &view, WorkbenchProjection::default());
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("popup-menu").is_none(),
            "the stale menu must close before the empty state takes focus"
        );
        assert!(header_focus.is_focused(window));
        assert_eq!(window.find("host-filter").label(), Some("All Hosts"));
    });
    assert!(
        view.read_with(&cx, |view, _| view.controller.is_none()),
        "the empty projection must not retain a Session controller"
    );
}

#[gpui_kit::test]
fn host_filter_round_trip_preserves_nested_expansion_state(cx: &mut TestAppContext) {
    let mut projection = preview();
    let mut deployment = session_projection("deployment");
    rehome(&mut deployment, "atlas", "main");
    deployment.subagents.push(SubagentProjection {
        key: SubagentKey::new(deployment.key.clone(), "child"),
        title: "Read-only child".to_owned(),
        continuable: false,
    });
    let deployment_key = deployment.key.clone();
    let deployment_id = session_id(&deployment_key);
    let child_id = logical_id("subagent", &[deployment_id.as_str(), "child"]);
    let mut review = session_projection("review");
    rehome(&mut review, "atlas", "review");
    let review_key = review.key.clone();
    let review_id = session_id(&review_key);
    let mut remote = session_projection("remote");
    rehome_on_host(&mut remote, "build", "metis-host", "release");
    projection.sessions.extend([deployment, review, remote]);

    let (handle, view, _) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let tree = view.read_with(&cx, |view, cx| view.navigation.read(cx).tree_state(cx));
    let deployment_item = TreeItem::new(deployment_id.clone(), "");
    let review_item = TreeItem::new(review_id.clone(), "");
    let child_item = TreeItem::new(child_id.clone(), "");
    let atlas_item = TreeItem::new(logical_id("project", &["host", "atlas"]), "");

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.open_session(deployment_key, window, cx);
        });
    });
    settle(&mut cx);
    confirm_tree_item(&mut cx, &tree, &deployment_item);
    tree.read_with(&cx, |tree, _| {
        assert!(tree.index_of(&child_item.id).is_some());
    });

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.open_session(review_key, window, cx);
        });
    });
    settle(&mut cx);
    confirm_tree_item(&mut cx, &tree, &atlas_item);
    tree.read_with(&cx, |tree, _| {
        assert!(tree.index_of(&review_item.id).is_none());
    });

    choose_host_filter(&mut cx, &view, 1);
    choose_host_filter(&mut cx, &view, 0);
    tree.read_with(&cx, |tree, _| {
        let atlas = tree
            .entry(tree.index_of(&atlas_item.id).expect("atlas Project"))
            .expect("atlas entry");
        assert!(!atlas.is_expanded(), "filtering must not reopen Projects");
        assert!(tree.index_of(&review_item.id).is_none());
    });

    confirm_tree_item(&mut cx, &tree, &atlas_item);
    tree.read_with(&cx, |tree, _| {
        assert!(
            tree.index_of(&review_item.id).is_some(),
            "the second Worktree must stay expanded"
        );
        assert!(
            tree.index_of(&deployment_item.id).is_some(),
            "the first Worktree must stay expanded"
        );
        assert!(
            tree.index_of(&child_item.id).is_some(),
            "Subagent expansion must survive the Host filter round-trip"
        );
    });
}

#[gpui_kit::test]
fn readonly_project_path_is_distinguishable_from_a_disabled_button(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    let focus = view.read_with(&cx, |view, cx| {
        view.navigation.read(cx).project_path_focus(cx)
    });
    let input = view.read_with(&cx, |view, cx| {
        view.navigation.read(cx).project_path_input(cx)
    });
    view.update(&mut cx, |view, _| {
        view.project_open = ProjectOpen::Opening {
            focus: None,
            following: None,
        };
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        let presentation = input.read(cx).presentation();
        assert!(
            !presentation.is_disabled(),
            "a readonly input must not set the disabled state"
        );
        assert!(
            presentation.is_readonly(),
            "the path stays readonly while opening"
        );
        assert_eq!(
            window.find("project-open").disabled(),
            Some(true),
            "the open action is unavailable while opening"
        );
        window.focus(&focus, cx);
        window.render_frame(cx);
        assert_eq!(
            window.find("project-path").focused(),
            Some(true),
            "a readonly input remains focusable"
        );
    });
}

#[gpui_kit::test]
fn running_turn_keeps_the_transcript_visible_and_queues_instead_of_resubmitting(
    cx: &mut TestAppContext,
) {
    let mut projection = preview();
    projection.sessions[0].execution = ExecutionState::Running;
    let (handle, _view, _) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, _| {
        let painted = test_support::texts(window);
        assert!(
            painted
                .iter()
                .any(|text| text.text().contains("请检查这个文件")),
            "a running turn must keep the transcript visible"
        );
        assert_eq!(
            window.find("composer-submit").label(),
            Some("Queue"),
            "a running turn queues instead of submitting again"
        );
    });
}

#[gpui_kit::test]
fn composer_shrink_keeps_the_timeline_tail_anchored(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let follows_tail = |cx: &VisualTestContext| {
        view.read_with(cx, |view, cx| {
            view.timeline
                .as_ref()
                .expect("timeline")
                .read(cx)
                .scroller_state(cx)
                .read(cx)
                .is_following_tail()
        })
    };
    assert!(follows_tail(&cx), "the timeline starts at its tail");
    let before = cx.update(|window, _| window.find("session-composer-region").bounds().size.height);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.projection.sessions[0] = decided_preview().sessions[0].clone();
            view.refresh_session_view(window, cx);
        });
    });
    settle(&mut cx);
    let after = cx.update(|window, _| window.find("session-composer-region").bounds().size.height);
    assert!(
        after < before,
        "the decided dock leaves the composer smaller: {after:?} vs {before:?}"
    );
    assert!(
        follows_tail(&cx),
        "removing the dock must not break tail following"
    );
}

#[gpui_kit::test]
fn assistant_stream_preserves_paused_reading_position(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let timeline_scroller = scroller(&view, &cx);
    timeline_scroller.update(&mut cx, |state, cx| state.scroll_to_item(0, cx));
    settle(&mut cx);
    let before = timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top());

    let mut projection = pending_preview();
    Rc::make_mut(&mut projection.sessions[0].items).push(TimelineItem::Model {
        id: "stream:session-1:1".to_owned(),
        markdown: "first".into(),
    });
    Rc::make_mut(&mut projection.sessions[0].turns)
        .last_mut()
        .expect("active Turn")
        .len += 1;
    replace(&mut cx, &view, projection.clone());
    assert_eq!(
        timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top()),
        before,
        "the first streamed row must not move a paused reader"
    );
    assert_eq!(
        view.read_with(&cx, |view, cx| view
            .timeline
            .as_ref()
            .expect("Timeline")
            .read(cx)
            .markdown_source("stream:session-1:1", cx)),
        "first"
    );

    for item in Rc::make_mut(&mut projection.sessions[0].items).iter_mut() {
        if matches!(item, TimelineItem::Model { id, .. } if id == "stream:session-1:1") {
            *item = TimelineItem::Model {
                id: "stream:session-1:1".to_owned(),
                markdown: "first and a longer second chunk".into(),
            };
        }
    }
    replace(&mut cx, &view, projection.clone());
    assert_eq!(
        timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top()),
        before,
        "a longer streamed update must keep the reading anchor"
    );

    for item in Rc::make_mut(&mut projection.sessions[0].items).iter_mut() {
        if matches!(item, TimelineItem::Model { id, .. } if id == "stream:session-1:1") {
            *item = TimelineItem::Model {
                id: "assistant-final".to_owned(),
                markdown: "first and a longer second chunk".into(),
            };
        }
    }
    replace(&mut cx, &view, projection);
    assert_eq!(
        timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top()),
        before,
        "settlement must not move the paused reader"
    );
}

fn multi_provider_models() -> (ModelRoute, ModelRoute, Rc<Vec<CatalogModel>>) {
    let alpha_route = ModelRoute {
        provider: "provider-alpha".to_owned(),
        model: "shared-id".to_owned(),
    };
    let beta_route = ModelRoute {
        provider: "provider-beta".to_owned(),
        model: "shared-id".to_owned(),
    };
    let fallback_route = ModelRoute {
        provider: "raw-provider".to_owned(),
        model: "unique-id".to_owned(),
    };
    let models = Rc::new(vec![
        CatalogModel {
            route: alpha_route.clone(),
            name: "Shared Model".to_owned(),
            provider_name: "Provider Alpha".to_owned(),
            efforts: vec![
                ModelEffort {
                    id: "low".to_owned(),
                    name: "Low".to_owned(),
                },
                ModelEffort {
                    id: "high".to_owned(),
                    name: "High".to_owned(),
                },
            ],
            default_effort: Some("low".to_owned()),
        },
        CatalogModel {
            route: beta_route.clone(),
            name: "Shared Model".to_owned(),
            provider_name: "Provider Beta".to_owned(),
            efforts: Vec::new(),
            default_effort: None,
        },
        CatalogModel {
            route: fallback_route,
            name: "Unique Model".to_owned(),
            provider_name: String::new(),
            efforts: Vec::new(),
            default_effort: None,
        },
    ]);
    (alpha_route, beta_route, models)
}

#[gpui_kit::test]
fn model_selector_groups_by_provider_disambiguates_duplicates_and_tracks_effort(
    cx: &mut TestAppContext,
) {
    let mut projection = preview();
    let (alpha_route, beta_route, models) = multi_provider_models();
    projection.sessions[0].models = models;
    projection.sessions[0].initial_selection = Some(ModelSelection {
        route: alpha_route,
        effort: Some("low".to_owned()),
    });

    let (handle, view, intents) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .unwrap();
    let focus = composer.read_with(&cx, super::composer::Composer::menu_focus);

    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Shared Model · Provider Alpha + Low")
        );
        window.focus(&focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).label(), Some("Model"));
        assert_eq!(menu.find(1usize).label(), Some("Effort"));
        menu.press("down", cx);
        menu.press("enter", cx);
        window.render_frame(cx);
        let submenu = window.within("submenu");
        assert_eq!(submenu.find(0usize).label(), Some("Provider Alpha"));
        assert_eq!(submenu.find(1usize).label(), Some("Shared Model"));
        assert_eq!(submenu.find(1usize).checked(), Some(true));
        // Index 2 is the group separator.
        assert_eq!(submenu.find(3usize).label(), Some("Provider Beta"));
        assert_eq!(submenu.find(4usize).label(), Some("Shared Model"));
        assert_eq!(submenu.find(4usize).checked(), Some(false));
        // Index 5 is the group separator; empty provider_name falls back to provider id.
        assert_eq!(submenu.find(6usize).label(), Some("raw-provider"));
        assert_eq!(submenu.find(7usize).label(), Some("Unique Model"));
        // Keyboard Down skips the separator and provider header directly to Provider Beta's model.
        window.press("down", cx);
        window.press("enter", cx);
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Shared Model · Provider Beta")
        );
        assert_eq!(window.find("model-effort").focused(), Some(true));
        // Plain model has no Effort submenu; Manage models… sits after a separator.
        window.press("enter", cx);
        let menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).label(), Some("Model"));
        assert_eq!(menu.find(2usize).label(), Some("Manage models…"));
        assert!(menu.try_find(3usize).is_none());
        window.press("escape", cx);
    });
    settle(&mut cx);

    set_draft(&mut cx, &view, "beta send", 0..4);
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[
            SessionIntent::SelectModel {
                session: session("one"),
                generation: 1,
                selection: ModelSelection {
                    route: beta_route,
                    effort: None,
                },
            },
            SessionIntent::Send {
                session: session("one"),
                generation: 1,
                request_id: "metis:test-device:1".to_owned(),
                text: "beta send".to_owned(),
                mode: PromptMode::Queue,
            },
        ]
    );
}

fn assert_two_provider_failures(window: &mut gpui_kit::Window) {
    let menu = window.within("popup-menu");
    assert_eq!(menu.find(3usize).label(), Some("2 providers failed"));
    assert_eq!(menu.find(4usize).label(), Some("DeepSeek: missing API key"));
    assert_eq!(
        menu.find(5usize).label(),
        Some("custom-gw: connection timed out")
    );
}

#[gpui_kit::test]
fn model_selector_surfaces_provider_failures_and_handles_empty_catalog(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .unwrap();
    let focus = composer.read_with(&cx, super::composer::Composer::menu_focus);

    let failure = |provider: &str, name: Option<&str>, reason: &str| CatalogProviderFailure {
        provider: provider.to_owned(),
        provider_name: name.map(str::to_owned),
        reason: reason.to_owned(),
    };
    composer.update(&mut cx, |composer, cx| {
        composer.set_catalog_failures(
            vec![
                failure("deepseek-official", Some("DeepSeek"), "missing API key"),
                failure("custom-gw", None, "connection timed out"),
            ],
            cx,
        );
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.focus(&focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        // Index 2 is the separator before failure status rows.
        assert_two_provider_failures(window);
        let mut menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).label(), Some("Model"));
        assert_eq!(menu.find(1usize).label(), Some("Effort"));
        assert_eq!(menu.find(7usize).label(), Some("Manage models…"));
        // Keyboard navigation traverses Model -> Effort -> Manage models… and wraps
        // back to Model without landing on separators or failure status labels.
        menu.press("down", cx);
        menu.press("down", cx);
        menu.press("down", cx);
        menu.press("down", cx);
        menu.press("left", cx);
        window.render_frame(cx);
        let submenu = window.within("submenu");
        assert_eq!(submenu.find(0usize).label(), Some("Provider"));
        window.press("down", cx);
        window.press("enter", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(window.find("model-effort").label(), Some("Model B + High"));
        assert_eq!(window.find("model-effort").focused(), Some(true));
        // Pressing Up from an unopened selection wraps to Manage models…, then Effort,
        // skipping failure labels and separators.
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        menu.press("up", cx);
        menu.press("up", cx);
        menu.press("left", cx);
        window.render_frame(cx);
        assert_eq!(window.within("submenu").find(0usize).label(), Some("Low"));
        window.press("enter", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert_eq!(window.find("model-effort").label(), Some("Model B + Low"));
        assert_eq!(window.find("model-effort").focused(), Some(true));
    });

    // When every provider fails and no models are available, the selector stays
    // openable to inspect setup guidance and failures while Send stays disabled.
    let intents_before_empty = intents.borrow().len();
    assert_eq!(intents_before_empty, 2);
    let mut empty = preview();
    empty.sessions[0].models = Rc::default();
    empty.sessions[0].initial_selection = None;
    replace(&mut cx, &view, empty);
    set_draft(&mut cx, &view, "cannot send without models", 0..4);
    settle(&mut cx);

    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Model unavailable")
        );
        assert_ne!(window.find("model-effort").disabled(), Some(true));
        assert_eq!(window.find("composer-submit").disabled(), Some(true));
        window.click("composer-submit", cx);
        window.focus(&focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        assert_two_provider_failures(window);
        let mut menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).label(), Some("No available models"));
        assert_eq!(menu.find(1usize).label(), Some("Configure models…"));
        // Keyboard navigation skips static labels/separators and stays on Configure models….
        menu.press("down", cx);
        menu.press("up", cx);
        assert!(window.try_find("popup-menu").is_some());
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().len(),
        intents_before_empty,
        "empty catalog disables Send and emits no extra intents"
    );
    cx.update(|window, _| {
        assert!(window.try_find("popup-menu").is_none());
        assert_eq!(window.find("model-effort").focused(), Some(true));
    });
}

#[gpui_kit::test]
fn model_selector_empty_catalog_without_failures_shows_setup_guidance(cx: &mut TestAppContext) {
    let mut empty = preview();
    empty.sessions[0].models = Rc::default();
    empty.sessions[0].initial_selection = None;
    let (handle, view, intents) = open_preview(cx, empty.clone());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .unwrap();
    let focus = composer.read_with(&cx, super::composer::Composer::menu_focus);
    set_draft(&mut cx, &view, "cannot send without models", 0..4);
    settle(&mut cx);

    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Model unavailable")
        );
        assert_ne!(window.find("model-effort").disabled(), Some(true));
        assert_eq!(window.find("composer-submit").disabled(), Some(true));
        window.click("composer-submit", cx);
        window.focus(&focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).label(), Some("No available models"));
        assert_eq!(menu.find(1usize).label(), Some("Configure models…"));
        assert!(menu.try_find(2usize).is_none());
        menu.press("down", cx);
        menu.press("up", cx);
        assert!(window.try_find("popup-menu").is_some());
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
    cx.update(|window, _| {
        assert!(window.try_find("popup-menu").is_none());
        assert_eq!(window.find("model-effort").focused(), Some(true));
    });

    // Offline or loading sessions without models keep the trigger disabled.
    let mut offline = empty.clone();
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    settle(&mut cx);
    cx.update(|window, _| {
        assert_eq!(window.find("model-effort").disabled(), Some(true));
    });

    let mut loading = empty;
    loading.sessions[0].loading_models = true;
    replace(&mut cx, &view, loading);
    settle(&mut cx);
    cx.update(|window, _| {
        assert_eq!(window.find("model-effort").label(), Some("Loading models…"));
        assert_eq!(window.find("model-effort").disabled(), Some(true));
    });
}

#[gpui_kit::test]
fn model_selector_disambiguates_duplicate_provider_display_names(cx: &mut TestAppContext) {
    let mut projection = preview();
    let route_a = ModelRoute {
        provider: "gateway-east".to_owned(),
        model: "shared-id".to_owned(),
    };
    let route_b = ModelRoute {
        provider: "gateway-west".to_owned(),
        model: "shared-id".to_owned(),
    };
    projection.sessions[0].models = Rc::new(vec![
        CatalogModel {
            route: route_a.clone(),
            name: "Shared Model".to_owned(),
            provider_name: "Acme Gateway".to_owned(),
            efforts: Vec::new(),
            default_effort: None,
        },
        CatalogModel {
            route: route_b,
            name: "Shared Model".to_owned(),
            provider_name: "Acme Gateway".to_owned(),
            efforts: Vec::new(),
            default_effort: None,
        },
    ]);
    projection.sessions[0].initial_selection = Some(ModelSelection {
        route: route_a,
        effort: None,
    });

    let (handle, view, _) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .unwrap();
    let focus = composer.read_with(&cx, super::composer::Composer::menu_focus);

    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Shared Model · gateway-east/shared-id")
        );
        window.focus(&focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        menu.press("down", cx);
        menu.press("enter", cx);
        window.render_frame(cx);
        let submenu = window.within("submenu");
        assert_eq!(
            submenu.find(0usize).label(),
            Some("Acme Gateway (gateway-east)")
        );
        assert_eq!(submenu.find(1usize).label(), Some("Shared Model"));
        assert_eq!(
            submenu.find(3usize).label(),
            Some("Acme Gateway (gateway-west)")
        );
        assert_eq!(submenu.find(4usize).label(), Some("Shared Model"));
        window.press("escape", cx);
    });
}

// ---------------------------------------------------------------------------
// Models & Providers Settings GPUI Behavior Tests
// ---------------------------------------------------------------------------

mod models_settings_test_support {
    use std::{cell::RefCell, collections::HashMap, rc::Rc, time::Duration};

    use gpui_kit::{App, Task, VisualTestContext};
    use metis::{
        client::{
            CatalogModel, CatalogProviderFailure, ConfigurableProvider, CredentialInfo,
            DiscoveredModel, ModelCatalog, ModelDiscoveryRequest, ModelRoute, ModelSelection,
            SettingsDescription, SettingsNamespaceView, SettingsPathOp,
        },
        session_transport::{HostConfigError, SettingsRevisionConflict},
    };
    use serde_json::{Value, json};

    use super::super::models_settings::{
        HostBannerState, ModelsSettingsBackend, ModelsSettingsSnapshot,
    };

    /// Advance GPUI's simulated clock past `gpui_component::Sheet`'s hardcoded 150ms
    /// slide-in animation so right-aligned buttons rest inside the viewport.
    pub(super) fn settle_sheet(cx: &mut VisualTestContext) {
        super::settle(cx);
        cx.executor().advance_clock(Duration::from_millis(200));
        super::settle(cx);
    }

    pub(super) struct MockModelsState {
        pub(super) host_state: HostBannerState,
        pub(super) snapshot: ModelsSettingsSnapshot,
        pub(super) fail_next_save_conflict: Option<SettingsRevisionConflict>,
        pub(super) fail_next_set_credential: Option<HostConfigError>,
        pub(super) saved_credentials: Vec<(String, String)>,
        pub(super) unset_credentials: Vec<String>,
        pub(super) mutated_ops: Vec<(String, Vec<SettingsPathOp>, Option<u64>)>,
        pub(super) updated_patches: Vec<(String, Value, Option<u64>)>,
        pub(super) discovery_result: Result<Vec<DiscoveredModel>, String>,
        pub(super) load_count: usize,
    }

    #[derive(Clone)]
    pub(super) struct MockModelsBackend {
        pub(super) state: Rc<RefCell<MockModelsState>>,
    }

    impl MockModelsBackend {
        pub(super) fn new(snapshot: ModelsSettingsSnapshot) -> Self {
            Self {
                state: Rc::new(RefCell::new(MockModelsState {
                    host_state: HostBannerState::Connected,
                    snapshot,
                    fail_next_save_conflict: None,
                    fail_next_set_credential: None,
                    saved_credentials: Vec::new(),
                    unset_credentials: Vec::new(),
                    mutated_ops: Vec::new(),
                    updated_patches: Vec::new(),
                    discovery_result: Ok(Vec::new()),
                    load_count: 0,
                })),
            }
        }
    }

    impl ModelsSettingsBackend for MockModelsBackend {
        fn host_state(&self, _cx: &App) -> HostBannerState {
            self.state.borrow().host_state.clone()
        }

        fn load_snapshot(
            &self,
            _cx: &mut App,
        ) -> Task<Result<ModelsSettingsSnapshot, HostConfigError>> {
            let mut state = self.state.borrow_mut();
            state.load_count += 1;
            let snapshot = state.snapshot.clone();
            Task::ready(Ok(snapshot))
        }

        fn update_settings(
            &self,
            ns: String,
            patch: Value,
            expected_revision: Option<u64>,
            _cx: &mut App,
        ) -> Task<Result<SettingsNamespaceView, HostConfigError>> {
            let mut state = self.state.borrow_mut();
            if let Some(conflict) = state.fail_next_save_conflict.take() {
                if let Some(actual) = conflict.actual
                    && let Some(view) = state
                        .snapshot
                        .settings
                        .namespaces
                        .iter_mut()
                        .find(|entry| entry.ns == ns)
                {
                    view.revision = actual;
                }
                return Task::ready(Err(HostConfigError::RevisionConflict(conflict)));
            }
            state
                .updated_patches
                .push((ns.clone(), patch.clone(), expected_revision));
            let view = state
                .snapshot
                .settings
                .namespaces
                .iter_mut()
                .find(|entry| entry.ns == ns)
                .expect("mock namespace");
            view.revision += 1;
            view.value = patch;
            Task::ready(Ok(view.clone()))
        }

        #[allow(clippy::too_many_lines)] // Test mock applying Set/Unset mutations to snapshot providers.
        fn mutate_settings(
            &self,
            ns: String,
            ops: Vec<SettingsPathOp>,
            expected_revision: Option<u64>,
            _cx: &mut App,
        ) -> Task<Result<SettingsNamespaceView, HostConfigError>> {
            let mut state = self.state.borrow_mut();
            if let Some(conflict) = state.fail_next_save_conflict.take() {
                if let Some(actual) = conflict.actual
                    && let Some(view) = state
                        .snapshot
                        .settings
                        .namespaces
                        .iter_mut()
                        .find(|entry| entry.ns == ns)
                {
                    view.revision = actual;
                }
                return Task::ready(Err(HostConfigError::RevisionConflict(conflict)));
            }
            state
                .mutated_ops
                .push((ns.clone(), ops.clone(), expected_revision));
            let mut added_providers = Vec::new();
            let mut removed_providers = Vec::new();
            let result_view = {
                let view = state
                    .snapshot
                    .settings
                    .namespaces
                    .iter_mut()
                    .find(|entry| entry.ns == ns)
                    .expect("mock namespace");
                view.revision += 1;
                for op in ops {
                    match op {
                        SettingsPathOp::Set { path, value }
                            if path.len() == 2 && path[0] == "providers" =>
                        {
                            let provider_id = path[1].clone();
                            let display_name = value
                                .as_object()
                                .and_then(|obj| obj.get("displayName"))
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                                .unwrap_or(&provider_id)
                                .to_owned();
                            if let Some(providers) = view
                                .value
                                .as_object_mut()
                                .and_then(|obj| obj.get_mut("providers"))
                                .and_then(Value::as_object_mut)
                            {
                                providers.insert(provider_id.clone(), value.clone());
                            }
                            if let Some(user_providers) = view
                                .user
                                .as_mut()
                                .and_then(Value::as_object_mut)
                                .and_then(|obj| obj.get_mut("providers"))
                                .and_then(Value::as_object_mut)
                            {
                                user_providers.insert(provider_id.clone(), value);
                            }
                            added_providers.push((provider_id, display_name));
                        }
                        SettingsPathOp::Unset { path }
                            if path.len() == 2 && path[0] == "providers" =>
                        {
                            let provider_id = path[1].clone();
                            if let Some(providers) = view
                                .value
                                .as_object_mut()
                                .and_then(|obj| obj.get_mut("providers"))
                                .and_then(Value::as_object_mut)
                            {
                                providers.remove(&provider_id);
                            }
                            if let Some(user_providers) = view
                                .user
                                .as_mut()
                                .and_then(Value::as_object_mut)
                                .and_then(|obj| obj.get_mut("providers"))
                                .and_then(Value::as_object_mut)
                            {
                                user_providers.remove(&provider_id);
                            }
                            removed_providers.push(provider_id);
                        }
                        _ => {}
                    }
                }
                view.clone()
            };
            for (provider_id, display_name) in added_providers {
                if !state
                    .snapshot
                    .providers
                    .iter()
                    .any(|p| p.provider == provider_id)
                {
                    state.snapshot.providers.push(ConfigurableProvider {
                        provider: provider_id.clone(),
                        display_name,
                        settings_ns: ns.clone(),
                        settings_path: vec!["providers".to_owned(), provider_id],
                        declared: Some(true),
                        default_base_url: None,
                        native_auth: None,
                        base_url_env: Vec::new(),
                        error: None,
                    });
                }
            }
            for provider_id in removed_providers {
                // Custom user-declared entries disappear on Unset; built-in catalog presets
                // (`declared == Some(false)`) remain in `listConfigurableProviders` as dormant.
                state
                    .snapshot
                    .providers
                    .retain(|p| p.provider != provider_id || p.declared != Some(true));
            }
            Task::ready(Ok(result_view))
        }

        fn set_credential(
            &self,
            reference: String,
            value: String,
            _cx: &mut App,
        ) -> Task<Result<(), HostConfigError>> {
            let mut state = self.state.borrow_mut();
            if let Some(error) = state.fail_next_set_credential.take() {
                return Task::ready(Err(error));
            }
            state
                .saved_credentials
                .push((reference.clone(), value.clone()));
            state.snapshot.credentials.insert(
                reference,
                CredentialInfo {
                    configured: true,
                    source: Some("file".to_owned()),
                    writable: true,
                    masked: Some("sk-••••6789".to_owned()),
                },
            );
            Task::ready(Ok(()))
        }

        fn unset_credential(
            &self,
            reference: String,
            _cx: &mut App,
        ) -> Task<Result<(), HostConfigError>> {
            let mut state = self.state.borrow_mut();
            state.unset_credentials.push(reference.clone());
            state.snapshot.credentials.insert(
                reference,
                CredentialInfo {
                    configured: false,
                    source: None,
                    writable: true,
                    masked: None,
                },
            );
            Task::ready(Ok(()))
        }

        fn discover_models(
            &self,
            _settings_ns: String,
            _request: ModelDiscoveryRequest,
            _cx: &mut App,
        ) -> Task<Result<Vec<DiscoveredModel>, HostConfigError>> {
            let result = self.state.borrow().discovery_result.clone();
            Task::ready(result.map_err(|message| HostConfigError::ReadOnly {
                operation: "discoverModels",
                message,
            }))
        }
    }

    #[allow(clippy::too_many_lines)] // Declarative test fixture for Models Settings snapshots.
    pub(super) fn sample_models_snapshot(writable: bool) -> ModelsSettingsSnapshot {
        let pi_ai_schema = json!({
            "type": "object",
            "dict": {
                "providers": {
                    "type": "dict",
                    "inner": {
                        "type": "object",
                        "dict": {
                            "displayName": { "type": "string" },
                            "apiKeyEnv": {
                                "type": "string",
                                "meta": { "role": "credential-ref" }
                            },
                            "baseURL": { "type": "string" },
                            "api": {
                                "type": "union",
                                "list": [
                                    { "type": "const", "value": "openai-completions" },
                                    { "type": "const", "value": "anthropic-messages" }
                                ]
                            },
                            "models": {
                                "type": "array",
                                "inner": {
                                    "type": "object",
                                    "dict": {
                                        "id": { "type": "string", "meta": { "required": true } },
                                        "name": { "type": "string" }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });
        let default_schema = json!({
            "type": "object",
            "dict": {
                "provider": { "type": "string" },
                "model": { "type": "string" },
                "reasoningEffort": { "type": "string" }
            }
        });

        let mut credentials = HashMap::new();
        credentials.insert(
            "ALPHA_API_KEY".to_owned(),
            CredentialInfo {
                configured: false,
                source: None,
                writable,
                masked: None,
            },
        );
        credentials.insert(
            "BETA_API_KEY".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("file".to_owned()),
                writable,
                masked: Some("sk-••••beta".to_owned()),
            },
        );
        credentials.insert(
            "BROKEN_GW_API_KEY".to_owned(),
            CredentialInfo {
                configured: false,
                source: None,
                writable,
                masked: None,
            },
        );

        ModelsSettingsSnapshot {
            settings: SettingsDescription {
                writable,
                has_document: true,
                namespaces: vec![
                    SettingsNamespaceView {
                        ns: "llm-pi-ai".to_owned(),
                        auto_generate: false,
                        schema: pi_ai_schema,
                        value: json!({
                            "providers": {
                                "alpha": {
                                    "displayName": "Alpha Gateway",
                                    "apiKeyEnv": "ALPHA_API_KEY",
                                    "baseURL": "https://alpha.example/v1",
                                    "api": "openai-completions",
                                    "models": [{ "id": "alpha-1", "name": "Alpha One" }]
                                },
                                "beta": {
                                    "displayName": "Beta Gateway",
                                    "apiKeyEnv": "BETA_API_KEY",
                                    "baseURL": "https://beta.example/v1",
                                    "api": "openai-completions",
                                    "models": [{ "id": "beta-1", "name": "Beta One" }]
                                },
                                "broken-gw": {
                                    "displayName": "Broken Gateway",
                                    "apiKeyEnv": "BROKEN_GW_API_KEY",
                                    "baseURL": "https://broken.example/v1",
                                    "api": "openai-completions",
                                    "models": []
                                }
                            }
                        }),
                        base: None,
                        user: Some(json!({
                            "providers": {
                                "alpha": { "displayName": "Alpha Gateway" },
                                "beta": { "displayName": "Beta Gateway" },
                                "broken-gw": { "displayName": "Broken Gateway" }
                            }
                        })),
                        revision: 1,
                    },
                    SettingsNamespaceView {
                        ns: "agent-default-model".to_owned(),
                        auto_generate: false,
                        schema: default_schema,
                        value: json!({
                            "provider": "beta",
                            "model": "beta-1"
                        }),
                        base: None,
                        user: Some(json!({
                            "provider": "beta",
                            "model": "beta-1"
                        })),
                        revision: 1,
                    },
                ],
            },
            providers: vec![
                ConfigurableProvider {
                    provider: "alpha".to_owned(),
                    display_name: "Alpha Gateway".to_owned(),
                    settings_ns: "llm-pi-ai".to_owned(),
                    settings_path: vec!["providers".to_owned(), "alpha".to_owned()],
                    declared: Some(true),
                    default_base_url: None,
                    native_auth: None,
                    base_url_env: Vec::new(),
                    error: None,
                },
                ConfigurableProvider {
                    provider: "beta".to_owned(),
                    display_name: "Beta Gateway".to_owned(),
                    settings_ns: "llm-pi-ai".to_owned(),
                    settings_path: vec!["providers".to_owned(), "beta".to_owned()],
                    declared: Some(true),
                    default_base_url: None,
                    native_auth: None,
                    base_url_env: Vec::new(),
                    error: None,
                },
                ConfigurableProvider {
                    provider: "broken-gw".to_owned(),
                    display_name: "Broken Gateway".to_owned(),
                    settings_ns: "llm-pi-ai".to_owned(),
                    settings_path: vec!["providers".to_owned(), "broken-gw".to_owned()],
                    declared: Some(true),
                    default_base_url: None,
                    native_auth: None,
                    base_url_env: Vec::new(),
                    error: Some("authentication failed (HTTP 401)".to_owned()),
                },
            ],
            credentials,
            catalog: ModelCatalog {
                models: vec![CatalogModel {
                    route: ModelRoute {
                        provider: "beta".to_owned(),
                        model: "beta-1".to_owned(),
                    },
                    name: "Beta One".to_owned(),
                    provider_name: "Beta Gateway".to_owned(),
                    efforts: Vec::new(),
                    default_effort: None,
                }],
                default: ModelSelection {
                    route: ModelRoute {
                        provider: "beta".to_owned(),
                        model: "beta-1".to_owned(),
                    },
                    effort: None,
                },
                failures: vec![CatalogProviderFailure {
                    provider: "broken-gw".to_owned(),
                    provider_name: Some("Broken Gateway".to_owned()),
                    reason: "authentication failed (HTTP 401)".to_owned(),
                }],
            },
        }
    }

    #[allow(clippy::too_many_lines)] // Declarative test fixture covering singleton, env-backed, failing, and dormant presets.
    pub(super) fn sample_models_snapshot_with_catalog(writable: bool) -> ModelsSettingsSnapshot {
        let mut snapshot = sample_models_snapshot(writable);
        let deepseek_schema = json!({
            "type": "object",
            "dict": {
                "apiKeyEnv": {
                    "type": "string",
                    "meta": { "role": "credential-ref", "default": "DEEPSEEK_API_KEY" }
                },
                "baseURL": { "type": "string" }
            }
        });
        snapshot.settings.namespaces.push(SettingsNamespaceView {
            ns: "llm-deepseek".to_owned(),
            auto_generate: false,
            schema: deepseek_schema,
            value: json!({}),
            base: None,
            user: None,
            revision: 1,
        });

        snapshot.credentials.insert(
            "DEEPSEEK_API_KEY".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("file".to_owned()),
                writable,
                masked: Some("sk-ds-••••file".to_owned()),
            },
        );
        snapshot.credentials.insert(
            "ANTHROPIC_API_KEY".to_owned(),
            CredentialInfo {
                configured: true,
                source: Some("env".to_owned()),
                writable,
                masked: Some("sk-ant-••••env".to_owned()),
            },
        );

        // Singleton built-in provider (always configured).
        snapshot.providers.push(ConfigurableProvider {
            provider: "deepseek-official".to_owned(),
            display_name: "DeepSeek".to_owned(),
            settings_ns: "llm-deepseek".to_owned(),
            settings_path: vec![],
            declared: None,
            default_base_url: Some("https://api.deepseek.com".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        });
        // Dormant `llm-pi-ai` DeepSeek preset sharing `DEEPSEEK_API_KEY` with `deepseek-official`;
        // must stay dormant in `Built-in catalog` instead of duplicating DeepSeek in the left rail.
        snapshot.providers.push(ConfigurableProvider {
            provider: "deepseek".to_owned(),
            display_name: "DeepSeek".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "deepseek".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://api.deepseek.com".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        });
        // Dormant built-in preset with an env-backed key (`ANTHROPIC_API_KEY`), not in settings;
        // must stay dormant in `Built-in catalog` until explicitly enabled.
        snapshot.providers.push(ConfigurableProvider {
            provider: "anthropic".to_owned(),
            display_name: "anthropic".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "anthropic".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://api.anthropic.com".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        });
        // Catalog-active preset (not written in user settings, active via `catalog.models`;
        // `display_name == provider` to verify no redundant readonly ID pill).
        snapshot.providers.push(ConfigurableProvider {
            provider: "catalog-active".to_owned(),
            display_name: "catalog-active".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "catalog-active".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://catalog-active.example/v1".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        });
        snapshot.catalog.models.push(CatalogModel {
            route: ModelRoute {
                provider: "catalog-active".to_owned(),
                model: "active-1".to_owned(),
            },
            name: "Active One".to_owned(),
            provider_name: "catalog-active".to_owned(),
            efforts: Vec::new(),
            default_effort: None,
        });
        // Failing built-in preset (not in settings dict, stays visible in left rail).
        snapshot.providers.push(ConfigurableProvider {
            provider: "failing-preset".to_owned(),
            display_name: "Failing Preset".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "failing-preset".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://failing.example/v1".to_owned()),
            native_auth: None,
            base_url_env: Vec::new(),
            error: Some("quota exceeded".to_owned()),
        });

        // 15 dormant built-in catalog presets (exceeds CATALOG_PRESET_VISIBLE_LIMIT = 12).
        for (id, name, url) in [
            ("openai", "OpenAI", "https://api.openai.com/v1"),
            (
                "google",
                "Google Gemini",
                "https://generativelanguage.googleapis.com",
            ),
            ("groq", "Groq", "https://api.groq.com/openai/v1"),
            ("mistral", "Mistral", "https://api.mistral.ai/v1"),
            ("openrouter", "OpenRouter", "https://openrouter.ai/api/v1"),
            ("xai", "xAI", "https://api.x.ai/v1"),
            ("cerebras", "Cerebras", "https://api.cerebras.ai/v1"),
            ("cohere", "Cohere", "https://api.cohere.ai/v2"),
            (
                "fireworks",
                "Fireworks",
                "https://api.fireworks.ai/inference/v1",
            ),
            ("together", "Together", "https://api.together.xyz/v1"),
            ("perplexity", "Perplexity", "https://api.perplexity.ai"),
            (
                "bedrock",
                "Amazon Bedrock",
                "https://bedrock-runtime.us-east-1.amazonaws.com",
            ),
            (
                "vertex",
                "Google Vertex",
                "https://us-central1-aiplatform.googleapis.com",
            ),
            (
                "azure-openai",
                "Azure OpenAI",
                "https://example.openai.azure.com",
            ),
            ("zhipu", "Zhipu", "https://open.bigmodel.cn/api/paas/v4"),
        ] {
            snapshot.providers.push(ConfigurableProvider {
                provider: id.to_owned(),
                display_name: name.to_owned(),
                settings_ns: "llm-pi-ai".to_owned(),
                settings_path: vec!["providers".to_owned(), id.to_owned()],
                declared: Some(false),
                default_base_url: Some(url.to_owned()),
                native_auth: None,
                base_url_env: Vec::new(),
                error: None,
            });
        }

        snapshot
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Exercises all Models Settings entry points and Escape/STA-05 focus paths.
fn models_settings_entry_points_and_escape_focus_restoration(cx: &mut TestAppContext) {
    let backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(true),
    );
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    // 1. Open from top bar `Models…` button -> Escape closes Sheet and restores focus to `models_entry_focus`.
    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("models-settings-panel").is_some());
    });
    assert!(view.read_with(&cx, |view, _| view.models_settings_panel().is_some()));

    cx.update(|window, cx| {
        window.press("escape", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("models-settings-panel").is_none(),
            "Escape must close Models Settings sheet"
        );
        assert_eq!(
            window.find("models-settings-entry").focused(),
            Some(true),
            "Escape must restore focus to top-bar Models… button"
        );
    });
    assert!(view.read_with(&cx, |view, _| view.models_settings_panel().is_none()));

    // 2. Open from Composer non-empty menu (`Manage models…`) -> Escape restores focus to Composer model trigger.
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("composer");
    let model_focus = composer.read_with(&cx, super::composer::Composer::menu_focus);
    cx.update(|window, cx| {
        window.focus(&model_focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        // Non-empty default preview has: 0=Model, 1=Effort, 2=sep, 3=Manage models….
        assert_eq!(menu.find(3usize).label(), Some("Manage models…"));
        menu.press("up", cx);
        menu.press("enter", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("models-settings-panel").is_some(),
            "Manage models… must open Models Settings sheet"
        );
    });
    cx.update(|window, cx| {
        window.press("escape", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("models-settings-panel").is_none());
        assert_eq!(
            window.find("model-effort").focused(),
            Some(true),
            "Escape after opening from Manage models… must restore focus to model-effort trigger"
        );
    });

    // 3. Open from Composer empty-catalog menu (`Configure models…`) -> Escape restores focus to model trigger.
    let mut empty = preview();
    empty.sessions[0].models = Rc::default();
    empty.sessions[0].initial_selection = None;
    replace(&mut cx, &view, empty);
    settle(&mut cx);
    cx.update(|window, cx| {
        window.focus(&model_focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let mut menu = window.within("popup-menu");
        assert_eq!(menu.find(1usize).label(), Some("Configure models…"));
        menu.press("down", cx);
        menu.press("enter", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("models-settings-panel").is_some(),
            "Configure models… must open Models Settings sheet"
        );
    });
    cx.update(|window, cx| {
        window.press("escape", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("models-settings-panel").is_none());
        assert_eq!(
            window.find("model-effort").focused(),
            Some(true),
            "Escape after opening from Configure models… must restore focus to model-effort trigger"
        );
    });

    // 4. STA-05: Opening while ReviewRail is open -> Escape closes ONLY Models Settings and keeps ReviewRail open!
    cx.update(|window, cx| {
        window.click("worktree-diff", cx);
    });
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_some()));

    cx.update(|window, cx| {
        window.click("models-settings-entry", cx);
    });
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.models_settings_panel().is_some()));

    cx.update(|window, cx| {
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert!(
        view.read_with(&cx, |view, _| view.models_settings_panel().is_none()),
        "Escape must close Models Settings sheet"
    );
    assert!(
        view.read_with(&cx, |view, _| view.review_rail.is_some()),
        "Escape on Models Settings must NOT close the underlying ReviewRail"
    );
    cx.update(|window, _| {
        assert_eq!(window.find("models-settings-entry").focused(), Some(true));
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Exercises masking, Debug redaction, Undo/Redo blocking, and all 5 wipe paths.
fn models_settings_secret_input_masking_debug_redaction_undo_hardening_and_wipes(
    cx: &mut TestAppContext,
) {
    use gpui_kit::component::input::{Redo, Undo};

    let backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(true),
    );
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);
    cx.update(|window, cx| {
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");
    let secret_input = panel.read_with(&cx, |panel, _| panel.secret_input());

    // Masked by default; mask toggle flips state.
    assert!(
        secret_input.read_with(&cx, |input, _| input.presentation().is_masked()),
        "secret input must be masked by default"
    );

    let secret_v1 = "sk-secret-undo-hardening-112233";
    cx.update(|window, cx| {
        let focus = secret_input.focus_handle(cx);
        window.focus(&focus, cx);
        window.render_frame(cx);
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert(secret_v1, window, cx);
        });
        window.render_frame(cx);
    });
    settle(&mut cx);
    assert!(!secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert_eq!(
        secret_input.read_with(&cx, |input, _| input.value().to_string()),
        secret_v1
    );

    // Custom Debug output must never leak typed API key.
    let debug_str = panel.read_with(&cx, |panel, _| format!("{panel:?}"));
    assert!(
        !debug_str.contains(secret_v1),
        "ModelsSettingsPanel Debug leaked secret: {debug_str}"
    );

    // Undo / Redo dispatched in the secret input wrap must be intercepted and cannot mutate/replay.
    cx.update(|window, cx| {
        let focus = secret_input.focus_handle(cx);
        window.focus(&focus, cx);
        window.render_frame(cx);
        window.dispatch_action(Box::new(Undo), cx);
        window.dispatch_action(Box::new(Redo), cx);
        window.render_frame(cx);
    });
    settle(&mut cx);
    assert_eq!(
        secret_input.read_with(&cx, |input, _| input.value().to_string()),
        secret_v1,
        "capture-phase Undo/Redo interception must prevent undo stack execution"
    );

    // Path A: Discard resets masked == true, clears text, and prevents Undo replay.
    cx.update(|window, cx| {
        window.click("models-settings-discard", cx);
    });
    settle(&mut cx);
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));
    cx.update(|window, cx| {
        let focus = secret_input.focus_handle(cx);
        window.focus(&focus, cx);
        window.dispatch_action(Box::new(Undo), cx);
        window.dispatch_action(Box::new(Redo), cx);
    });
    settle(&mut cx);
    assert!(
        secret_input.read_with(&cx, |input, _| input.value().is_empty()),
        "Undo/Redo after Discard must never replay the cleared secret"
    );

    // Path B: Switching providers after confirming draft guard resets masked == true and wipes draft.
    let secret_v2 = "sk-secret-switch-wipe-445566";
    cx.update(|window, cx| {
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert(secret_v2, window, cx);
        });
        window.render_frame(cx);
        window.click("models-nav-provider-beta", cx);
    });
    settle(&mut cx);
    assert!(panel.read_with(&cx, |panel, _| panel.has_pending_nav_guard()));
    cx.update(|window, cx| {
        window.click("models-guard-discard", cx);
    });
    settle(&mut cx);
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));

    // Path C: Saving credential saves exact secret then resets masked == true and wipes draft.
    let secret_v3 = "sk-secret-save-wipe-778899";
    cx.update(|window, cx| {
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert(secret_v3, window, cx);
        });
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);
    assert_eq!(
        backend.state.borrow().saved_credentials.as_slice(),
        &[("ALPHA_API_KEY".to_owned(), secret_v3.to_owned())]
    );
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));

    // Path D: First Escape while replacing a key cancels replacement and wipes/re-masks the
    // secret without closing the Sheet; a second Escape closes the Sheet.
    let secret_v4 = "sk-secret-escape-wipe-001122";
    cx.update(|window, cx| {
        window.click("models-credential-replace", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        let focus = secret_input.focus_handle(cx);
        window.focus(&focus, cx);
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert(secret_v4, window, cx);
        });
        window.render_frame(cx);
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert!(
        view.read_with(&cx, |view, _| view.models_settings_panel().is_some()),
        "first Escape in Replace key mode must cancel replacement without closing the Sheet"
    );
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));
    cx.update(|window, cx| {
        assert!(window.try_find("models-credential-summary").is_some());
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.models_settings_panel().is_none()));

    // Path E: Explicit `close_models_settings` also wipes secret and resets masked == true.
    cx.update(|window, cx| {
        window.click("models-settings-entry", cx);
    });
    settle(&mut cx);
    let panel2 = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel reopened");
    let secret_input2 = panel2.read_with(&cx, |panel, _| panel.secret_input());
    cx.update(|window, cx| {
        secret_input2.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert("sk-close-method-wipe-334455", window, cx);
        });
        view.update(cx, |view, cx| view.close_models_settings(window, cx));
    });
    settle(&mut cx);
    assert!(secret_input2.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input2.read_with(&cx, |input, _| input.value().is_empty()));
}

#[gpui_kit::test]
fn models_settings_offline_and_readonly_disable_mutations_with_banners(cx: &mut TestAppContext) {
    use super::models_settings::HostBannerState;

    // 1. Offline state
    let offline_backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(true),
    );
    offline_backend.state.borrow_mut().host_state =
        HostBannerState::Offline("connection refused".to_owned());

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(offline_backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.click("models-settings-entry", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.try_find("models-settings-offline-banner").is_some());
        assert_eq!(
            window.find("models-nav-add-provider").disabled(),
            Some(true)
        );
        assert_eq!(window.find("models-settings-save").disabled(), Some(true));
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert_eq!(window.find("models-settings-save").disabled(), Some(true));
        assert_eq!(window.find("models-remove-provider").disabled(), Some(true));
        assert_eq!(window.find("models-discover-button").disabled(), Some(true));
    });
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.close_models_settings(window, cx));
    });
    settle(&mut cx);

    // 2. Read-only state (Host connected, settings.writable = false)
    let readonly_backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(false),
    );
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(readonly_backend.clone())));
    });
    cx.update(|window, cx| {
        window.click("models-settings-entry", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.try_find("models-settings-readonly-banner").is_some());
        assert!(window.try_find("models-settings-offline-banner").is_none());
        assert_eq!(
            window.find("models-nav-add-provider").disabled(),
            Some(true)
        );
        assert_eq!(window.find("models-settings-save").disabled(), Some(true));
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert_eq!(window.find("models-settings-save").disabled(), Some(true));
        assert_eq!(window.find("models-remove-provider").disabled(), Some(true));
    });
    assert_eq!(readonly_backend.state.borrow().mutated_ops.len(), 0);
}

#[gpui_kit::test]
fn models_settings_revision_conflict_surfaces_banner_and_reload_latest_recovers(
    cx: &mut TestAppContext,
) {
    use metis::session_transport::SettingsRevisionConflict;

    let backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(true),
    );
    backend.state.borrow_mut().fail_next_save_conflict = Some(SettingsRevisionConflict {
        ns: "llm-pi-ai".to_owned(),
        expected: Some(1),
        actual: Some(2),
        message: "revision mismatch".to_owned(),
    });

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);
    cx.update(|window, cx| {
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");

    // Edit displayName and trigger Save -> hits simulated RevisionConflict.
    let display_input = panel
        .read_with(&cx, |panel, _| panel.provider_field_input("displayName"))
        .expect("displayName input");
    cx.update(|window, cx| {
        display_input.update(cx, |input, cx| {
            input.set_value("Alpha Gateway Updated", window, cx);
        });
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);

    cx.update(|window, _| {
        assert!(
            window.try_find("models-settings-conflict-banner").is_some(),
            "RevisionConflict must surface conflict banner"
        );
    });
    assert_eq!(backend.state.borrow().mutated_ops.len(), 0);

    // Click `Reload latest` -> clears conflict and fetches revision 2.
    let loads_before = backend.state.borrow().load_count;
    cx.update(|window, cx| {
        window.click("models-conflict-reload", cx);
    });
    settle(&mut cx);
    assert!(backend.state.borrow().load_count > loads_before);
    cx.update(|window, _| {
        assert!(window.try_find("models-settings-conflict-banner").is_none());
    });

    // Now edit and save again -> succeeds with expected_revision == Some(2).
    let refreshed_input = panel
        .read_with(&cx, |panel, _| panel.provider_field_input("displayName"))
        .expect("refreshed displayName input");
    cx.update(|window, cx| {
        refreshed_input.update(cx, |input, cx| {
            input.set_value("Alpha Gateway Recovered", window, cx);
        });
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);

    let ops = backend.state.borrow().mutated_ops.clone();
    assert_eq!(ops.len(), 1);
    assert_eq!(ops[0].0, "llm-pi-ai");
    assert_eq!(ops[0].2, Some(2));
}

#[gpui_kit::test]
fn models_settings_issues_view_and_one_click_jump_to_failing_provider(cx: &mut TestAppContext) {
    use super::models_settings::NavSection;

    let backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(true),
    );
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend)));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");

    cx.update(|window, cx| {
        assert!(window.try_find("models-nav-issues").is_some());
        window.click("models-nav-issues", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.selected_section().clone()),
        NavSection::Issues
    );

    cx.update(|window, cx| {
        assert!(window.try_find("models-issues-view").is_some());
        assert!(window.try_find("models-issue-row-broken-gw").is_some());
        window.click("models-issue-fix-broken-gw", cx);
    });
    settle(&mut cx);

    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.selected_section().clone()),
        NavSection::Provider("broken-gw".to_owned())
    );
    cx.update(|window, _| {
        assert!(window.try_find("models-provider-error").is_some());
    });
}

#[gpui_kit::test]
fn models_settings_unsaved_draft_guard_keep_editing_and_discard_switch(cx: &mut TestAppContext) {
    use super::models_settings::NavSection;

    let backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(true),
    );
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend)));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);
    cx.update(|window, cx| {
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");

    // Make provider draft dirty, then attempt to switch to beta.
    let display_input = panel
        .read_with(&cx, |panel, _| panel.provider_field_input("displayName"))
        .expect("displayName input");
    cx.update(|window, cx| {
        display_input.update(cx, |input, cx| {
            input.set_value("Alpha Gateway Draft", window, cx);
        });
        window.render_frame(cx);
        window.click("models-nav-provider-beta", cx);
    });
    settle(&mut cx);

    assert!(panel.read_with(&cx, |panel, _| panel.has_pending_nav_guard()));
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.selected_section().clone()),
        NavSection::Provider("alpha".to_owned())
    );
    cx.update(|window, cx| {
        assert!(window.try_find("models-settings-unsaved-guard").is_some());
        window.click("models-guard-keep", cx);
    });
    settle(&mut cx);

    assert!(!panel.read_with(&cx, |panel, _| panel.has_pending_nav_guard()));
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.selected_section().clone()),
        NavSection::Provider("alpha".to_owned())
    );
    assert!(panel.read_with(
        &cx,
        super::models_settings::ModelsSettingsPanel::has_unsaved_changes
    ));

    // Trigger guard again and choose `Discard & switch`.
    cx.update(|window, cx| {
        window.click("models-nav-provider-beta", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        window.click("models-guard-discard", cx);
    });
    settle(&mut cx);

    assert!(!panel.read_with(&cx, |panel, _| panel.has_pending_nav_guard()));
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.selected_section().clone()),
        NavSection::Provider("beta".to_owned())
    );
    assert!(!panel.read_with(
        &cx,
        super::models_settings::ModelsSettingsPanel::has_unsaved_changes
    ));
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Exercises partial-save recovery from Add mode through retry.
fn models_settings_partial_save_step2_credential_failure_resyncs_and_recovers(
    cx: &mut TestAppContext,
) {
    use metis::session_transport::HostConfigError;

    use super::models_settings::NavSection;

    let backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(true),
    );
    backend.state.borrow_mut().fail_next_set_credential = Some(HostConfigError::ReadOnly {
        operation: "credentials/set",
        message: "credential store temporarily locked".to_owned(),
    });

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);

    cx.update(|window, cx| {
        window.click("models-nav-add-provider", cx);
    });
    settle(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");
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

    let loads_before = backend.state.borrow().load_count;
    cx.update(|window, cx| {
        id_input.update(cx, |input, cx| input.set_value("gamma", window, cx));
        display_input.update(cx, |input, cx| {
            input.set_value("Gamma Gateway", window, cx);
        });
        base_url_input.update(cx, |input, cx| {
            input.set_value("https://gamma.example/v1", window, cx);
        });
        secret_input.update(cx, |input, cx| {
            input.set_value("sk-gamma-retry-secret", window, cx);
        });
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);

    // Step 1 created the provider and bumped revision; Step 2 failed -> panel must transition to
    // the persisted provider, reload the new revision, keep the error banner, and wipe the secret.
    assert_eq!(backend.state.borrow().mutated_ops.len(), 1);
    assert_eq!(backend.state.borrow().saved_credentials.len(), 0);
    assert!(backend.state.borrow().load_count > loads_before);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.selected_section().clone()),
        NavSection::Provider("gamma".to_owned())
    );
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    cx.update(|window, _| {
        assert!(
            window.try_find("models-settings-error-notice").is_some(),
            "credential failure banner must survive partial-save snapshot resync"
        );
    });

    // Retry only the API key: must NOT re-run mutate_settings or hit RevisionConflict.
    cx.update(|window, cx| {
        secret_input.update(cx, |input, cx| {
            input.set_value("sk-gamma-retry-secret", window, cx);
        });
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);

    assert_eq!(
        backend.state.borrow().mutated_ops.len(),
        1,
        "retrying API key after partial save must not re-mutate unchanged provider settings"
    );
    assert_eq!(
        backend.state.borrow().saved_credentials.as_slice(),
        &[(
            "GAMMA_API_KEY".to_owned(),
            "sk-gamma-retry-secret".to_owned()
        )]
    );
    cx.update(|window, _| {
        assert!(window.try_find("models-credential-summary").is_some());
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Verifies optional boolean defaults, model-row Switch, and no silent false injection.
fn models_settings_boolean_model_row_switch_and_no_silent_false_injection(cx: &mut TestAppContext) {
    use metis::client::SettingsPathOp;
    use serde_json::json;

    let mut snapshot = models_settings_test_support::sample_models_snapshot(true);
    // Augment schema with optional top-level and model-row booleans (both with and without default).
    let pi_ai = snapshot
        .settings
        .namespaces
        .iter_mut()
        .find(|ns| ns.ns == "llm-pi-ai")
        .expect("llm-pi-ai");
    let provider_dict = pi_ai.schema["dict"]["providers"]["inner"]["dict"]
        .as_object_mut()
        .expect("provider dict");
    provider_dict.insert("debugMode".to_owned(), json!({ "type": "boolean" }));
    provider_dict.insert(
        "strictSsl".to_owned(),
        json!({ "type": "boolean", "meta": { "default": true } }),
    );
    let model_dict = provider_dict["models"]["inner"]["dict"]
        .as_object_mut()
        .expect("model dict");
    model_dict.insert("reasoning".to_owned(), json!({ "type": "boolean" }));
    model_dict.insert(
        "supportsTools".to_owned(),
        json!({ "type": "boolean", "meta": { "default": true } }),
    );

    let backend = models_settings_test_support::MockModelsBackend::new(snapshot);
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);
    cx.update(|window, cx| {
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");
    let secret_input = panel.read_with(&cx, |panel, _| panel.secret_input());

    // 1. Saving only an API key must NOT write settings or inject omitted optional booleans.
    cx.update(|window, cx| {
        secret_input.update(cx, |input, cx| {
            input.set_value("sk-alpha-bool-check", window, cx);
        });
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);
    assert!(
        backend.state.borrow().mutated_ops.is_empty(),
        "saving only a credential must not inject omitted optional booleans into settings"
    );

    // 2. Expand model row 0: Switch must render for both model booleans with schema defaults respected.
    cx.update(|window, cx| {
        window.click("models-row-toggle-0", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(
            window.try_find("models-row-0-reasoning").is_some(),
            "model-row boolean Switch must render"
        );
        assert!(
            window.try_find("models-row-0-supportsTools").is_some(),
            "model-row boolean Switch with default=true must render"
        );
        // Toggle only `reasoning` (default false -> true); leave `supportsTools` untouched.
        window.click("models-row-0-reasoning", cx);
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);

    let ops = backend.state.borrow().mutated_ops.clone();
    assert_eq!(ops.len(), 1);
    let SettingsPathOp::Set { value, .. } = &ops[0].1[0] else {
        panic!("expected Set op");
    };
    let obj = value.as_object().expect("provider object");
    assert!(
        !obj.contains_key("debugMode"),
        "untouched optional bool must not be injected"
    );
    assert!(
        !obj.contains_key("strictSsl"),
        "untouched default-true bool must not be injected"
    );
    let model0 = obj["models"][0].as_object().expect("model 0");
    assert_eq!(model0.get("reasoning"), Some(&json!(true)));
    assert!(
        !model0.contains_key("supportsTools"),
        "untouched optional model-row bool must not be injected"
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Verifies Sheet × button, backdrop click, and re-open guard secret wipes.
fn models_settings_sheet_close_button_and_backdrop_wipe_secret_and_undo(cx: &mut TestAppContext) {
    use gpui_kit::{
        Modifiers,
        component::input::{Redo, Undo},
        point,
    };

    let backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(true),
    );
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend)));
    });
    settle(&mut cx);

    // 1. Built-in Sheet `×` close button triggers Sheet::on_close and wipes secret + undo history.
    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);
    cx.update(|window, cx| {
        assert!(window.try_find("models-settings-header").is_some());
        assert!(
            window.try_find("models-settings-close").is_none(),
            "Sheet-hosted panel must rely on Sheet's single × close button"
        );
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);

    let panel1 = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");
    let secret1 = panel1.read_with(&cx, |panel, _| panel.secret_input());
    cx.update(|window, cx| {
        secret1.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert("sk-close-x-button-wipe", window, cx);
        });
        window.render_frame(cx);
        window.within("sheet-content").click("close", cx);
    });
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.models_settings_panel().is_none()));
    assert!(secret1.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret1.read_with(&cx, |input, _| input.value().is_empty()));
    cx.update(|window, cx| {
        let focus = secret1.focus_handle(cx);
        window.focus(&focus, cx);
        window.dispatch_action(Box::new(Undo), cx);
        window.dispatch_action(Box::new(Redo), cx);
    });
    settle(&mut cx);
    assert!(secret1.read_with(&cx, |input, _| input.value().is_empty()));

    // 2. Backdrop overlay click triggers Sheet::on_close and wipes secret + undo history.
    cx.update(|window, cx| {
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);
    cx.update(|window, cx| {
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);
    let panel2 = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel reopened");
    let secret2 = panel2.read_with(&cx, |panel, _| panel.secret_input());
    cx.update(|window, cx| {
        secret2.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert("sk-backdrop-click-wipe", window, cx);
        });
        window.render_frame(cx);
    });
    cx.simulate_click(point(px(20.), px(200.)), Modifiers::default());
    settle(&mut cx);
    assert!(
        view.read_with(&cx, |view, _| view.models_settings_panel().is_none()),
        "backdrop click must close Sheet and clear models_settings_panel"
    );
    assert!(secret2.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret2.read_with(&cx, |input, _| input.value().is_empty()));

    // 3. Re-opening while already open wipes the prior panel's secret before replacing it.
    cx.update(|window, cx| {
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);
    cx.update(|window, cx| {
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);
    let panel3 = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel opened");
    let secret3 = panel3.read_with(&cx, |panel, _| panel.secret_input());
    cx.update(|window, cx| {
        secret3.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert("sk-reopen-guard-wipe", window, cx);
        });
        view.update(cx, |view, cx| {
            view.open_models_settings_from_header(window, cx);
        });
    });
    settle(&mut cx);
    assert!(secret3.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret3.read_with(&cx, |input, _| input.value().is_empty()));
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Verifies dynamic Add-mode cred ref, apiKeyEnv clearing, auto-expand on model error, and keyboard nav.
fn models_settings_dynamic_cred_ref_clear_api_key_env_auto_expand_and_keyboard_nav(
    cx: &mut TestAppContext,
) {
    use metis::client::SettingsPathOp;

    use super::models_settings::NavSection;

    let backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(true),
    );
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");

    // 1. Default Model choice and left-rail nav items are Tab-reachable buttons with Enter activation.
    cx.update(|window, cx| {
        assert_ne!(
            window.find("models-default-choice-beta-beta-1").disabled(),
            Some(true)
        );
        let mut reached_choice = false;
        let mut reached_nav_alpha = false;
        for _ in 0..20 {
            window.press("tab", cx);
            window.render_frame(cx);
            if window.find("models-default-choice-beta-beta-1").focused() == Some(true) {
                reached_choice = true;
            }
            if window.find("models-nav-provider-alpha").focused() == Some(true) {
                reached_nav_alpha = true;
            }
            if reached_choice && reached_nav_alpha {
                break;
            }
        }
        assert!(
            reached_choice,
            "Tab traversal must reach Default Model choice buttons"
        );
        assert!(
            reached_nav_alpha,
            "Tab traversal must reach left-rail provider nav items"
        );
        // Tab back to `models-nav-provider-alpha` if needed and activate via Enter.
        for _ in 0..20 {
            if window.find("models-nav-provider-alpha").focused() == Some(true) {
                break;
            }
            window.press("tab", cx);
            window.render_frame(cx);
        }
        assert_eq!(
            window.find("models-nav-provider-alpha").focused(),
            Some(true)
        );
        window.press("enter", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.selected_section().clone()),
        NavSection::Provider("alpha".to_owned()),
        "Enter on a focused left-rail nav item must activate it"
    );

    cx.update(|window, cx| {
        window.click("models-nav-add-provider", cx);
    });
    settle(&mut cx);

    // 2. Add-mode credential ref preview updates dynamically as Provider ID changes.
    assert_eq!(
        panel.read_with(
            &cx,
            super::models_settings::ModelsSettingsPanel::live_credential_ref_for_test
        ),
        Some("CUSTOM_API_KEY".to_owned())
    );
    let id_input = panel
        .read_with(&cx, |panel, _| panel.provider_id_input())
        .expect("provider id input");
    cx.update(|window, cx| {
        id_input.update(cx, |input, cx| {
            input.set_value("my-custom-gw", window, cx);
        });
        window.render_frame(cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(
            &cx,
            super::models_settings::ModelsSettingsPanel::live_credential_ref_for_test
        ),
        Some("MY_CUSTOM_GW_API_KEY".to_owned())
    );

    // Discard Add draft and switch to `alpha` via nav rail.
    cx.update(|window, cx| {
        window.click("models-settings-discard", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.selected_section().clone()),
        NavSection::Provider("alpha".to_owned())
    );

    // 3. Collapsed model row with validation error auto-expands on Save.
    cx.update(|window, cx| {
        window.click("models-add-row-button", cx);
    });
    settle(&mut cx);
    // Collapse the newly added empty row (index 1), then click Save -> must auto-expand row 1.
    cx.update(|window, cx| {
        window.click("models-row-toggle-1", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.model_row_expanded(1)),
        Some(false)
    );
    cx.update(|window, cx| {
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.model_row_expanded(1)),
        Some(true),
        "validation failure on a collapsed model row must auto-expand that row"
    );
    assert_eq!(backend.state.borrow().mutated_ops.len(), 0);

    // Remove the invalid row, then clear explicit `apiKeyEnv` in Advanced and Save.
    cx.update(|window, cx| {
        window.click("models-row-remove-1", cx);
    });
    settle(&mut cx);
    let api_key_env_input = panel
        .read_with(&cx, |panel, _| panel.provider_field_input("apiKeyEnv"))
        .expect("apiKeyEnv input");
    cx.update(|window, cx| {
        api_key_env_input.update(cx, |input, cx| input.set_value("", window, cx));
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);

    let ops = backend.state.borrow().mutated_ops.clone();
    assert_eq!(ops.len(), 1);
    let SettingsPathOp::Set { value, .. } = &ops[0].1[0] else {
        panic!("expected Set op");
    };
    assert!(
        !value
            .as_object()
            .expect("provider object")
            .contains_key("apiKeyEnv"),
        "clearing explicit apiKeyEnv in Advanced must remove it instead of restoring original_object"
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Exercises left-rail filtering, catalog preset search/enable/remove, secret wipe, and upfront metadata.
fn models_settings_catalog_presets_filter_switch_secret_wipe_and_upfront_metadata(
    cx: &mut TestAppContext,
) {
    use super::models_settings::{AddProviderMode, NavSection};

    let backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot_with_catalog(true),
    );
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");

    // 1. Left rail lists ONLY configured, catalog-active, or failing providers — never dormant
    //    presets, even when their env var or shared credential (`ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`)
    //    is configured.
    let configured_ids = panel.read_with(&cx, |panel, _| panel.configured_provider_ids());
    let dormant_ids = panel.read_with(&cx, |panel, _| panel.dormant_catalog_provider_ids());
    for expected in [
        "deepseek-official",
        "alpha",
        "beta",
        "broken-gw",
        "catalog-active",
        "failing-preset",
    ] {
        assert!(
            configured_ids.iter().any(|id| id == expected),
            "expected {expected:?} in configured left rail: {configured_ids:?}"
        );
    }
    for dormant in [
        "deepseek",
        "anthropic",
        "openai",
        "google",
        "groq",
        "mistral",
    ] {
        assert!(
            !configured_ids.iter().any(|id| id == dormant),
            "dormant preset {dormant:?} must not appear in left rail"
        );
        assert!(
            dormant_ids.iter().any(|id| id == dormant),
            "dormant preset {dormant:?} must remain in Built-in catalog: {dormant_ids:?}"
        );
    }
    cx.update(|window, _| {
        assert!(
            window
                .try_find("models-nav-provider-deepseek-official")
                .is_some()
        );
        assert!(
            window
                .try_find("models-nav-provider-catalog-active")
                .is_some()
        );
        assert!(
            window
                .try_find("models-nav-provider-failing-preset")
                .is_some()
        );
        assert!(window.try_find("models-nav-provider-deepseek").is_none());
        assert!(window.try_find("models-nav-provider-anthropic").is_none());
        assert!(window.try_find("models-nav-provider-openai").is_none());
        assert!(window.try_find("models-nav-provider-groq").is_none());
    });

    // 2. Upfront Provider Detail metadata: identical display_name/provider omits redundant ID pill;
    //    source badge, namespace pill, and default endpoint are visible without expanding Advanced.
    cx.update(|window, cx| {
        window.click("models-nav-provider-catalog-active", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("models-provider-readonly-id").is_none(),
            "identical display_name == provider must not duplicate readonly ID pill"
        );
        assert!(window.try_find("models-provider-source-badge").is_some());
        assert!(window.try_find("models-provider-namespace").is_some());
        assert!(window.try_find("models-provider-endpoint").is_some());
        assert!(
            window.try_find("models-remove-provider").is_none(),
            "catalog-only preset not written in user settings must not offer Remove provider"
        );
    });

    // Singleton built-in provider with distinct display name renders readonly ID + upfront endpoint, no Remove.
    cx.update(|window, cx| {
        window.click("models-nav-provider-deepseek-official", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("models-provider-readonly-id").is_some());
        assert!(window.try_find("models-provider-source-badge").is_some());
        assert!(window.try_find("models-provider-namespace").is_some());
        assert!(window.try_find("models-provider-endpoint").is_some());
        assert!(
            window.try_find("models-remove-provider").is_none(),
            "singleton built-in provider must not offer Remove provider"
        );
    });

    // 3. `+ Add provider` defaults to Built-in catalog mode when dormant presets exist.
    cx.update(|window, cx| {
        window.click("models-nav-add-provider", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.add_mode()),
        AddProviderMode::Catalog
    );
    cx.update(|window, _| {
        assert!(window.try_find("models-add-mode-catalog").is_some());
        assert!(window.try_find("models-add-mode-custom").is_some());
        assert!(window.try_find("models-catalog-filter").is_some());
        assert!(window.try_find("models-catalog-truncated-hint").is_some());
        assert!(window.try_find("models-catalog-select-prompt").is_some());
        assert_eq!(window.find("models-settings-save").disabled(), Some(true));
    });

    // 3b. Selecting a dormant catalog preset whose credential is already configured surfaces
    //     a non-destructive summary instead of a blind empty password box, without `Clear key`.
    let filter_input = panel.read_with(&cx, |panel, _| panel.catalog_filter_input());
    cx.update(|window, cx| {
        filter_input.update(cx, |input, cx| input.set_value("anthropic", window, cx));
        window.render_frame(cx);
        window.click("models-catalog-preset-anthropic", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(
            window.try_find("models-credential-summary").is_some(),
            "dormant env-backed preset must surface existing credential summary"
        );
        assert!(
            window.try_find("models-credential-input").is_none(),
            "dormant preset with configured credential must not show a blind empty password box"
        );
        assert!(
            window.try_find("models-credential-clear").is_none(),
            "dormant preset must not expose Clear key before being enabled"
        );
        assert_eq!(
            window.find("models-credential-replace").label(),
            Some("Override key")
        );
        // Clicking `Override key` reveals the masked input; Cancel returns to the summary.
        window.click("models-credential-replace", cx);
        window.render_frame(cx);
        assert!(window.try_find("models-credential-input").is_some());
        window.click("models-credential-cancel-replace", cx);
        window.render_frame(cx);
        assert!(window.try_find("models-credential-summary").is_some());

        // File-backed shared credential (`DEEPSEEK_API_KEY`) must also surface its summary
        // without exposing `Clear key` before the dormant preset is enabled.
        filter_input.update(cx, |input, cx| input.set_value("deepseek", window, cx));
        window.render_frame(cx);
        window.click("models-catalog-preset-deepseek", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("models-credential-summary").is_some(),
            "dormant preset sharing a saved Host credential must surface existing summary"
        );
        assert!(window.try_find("models-credential-input").is_none());
        assert!(
            window.try_find("models-credential-clear").is_none(),
            "dormant preset sharing a file-backed key must not expose Clear key before being enabled"
        );
        assert_eq!(
            window.find("models-credential-replace").label(),
            Some("Replace key")
        );
    });

    // 4. Filter by default endpoint URL narrows the preset list and shows distinct endpoints.
    cx.update(|window, cx| {
        filter_input.update(cx, |input, cx| {
            input.set_value("groq.com", window, cx);
        });
        window.render_frame(cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        let groq_row = window.find("models-catalog-preset-groq");
        assert!(
            groq_row
                .label()
                .is_some_and(|label| label.contains("https://api.groq.com/openai/v1")),
            "preset row must expose default endpoint"
        );
        assert!(window.try_find("models-catalog-preset-openai").is_none());
        window.click("models-catalog-preset-groq", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel
            .selected_catalog_preset_id()
            .map(str::to_owned)),
        Some("groq".to_owned())
    );
    cx.update(|window, _| {
        assert!(window.try_find("models-catalog-selected-form").is_some());
        assert!(
            window
                .try_find("models-catalog-selected-endpoint")
                .is_some()
        );
        assert_ne!(window.find("models-settings-save").disabled(), Some(true));
    });

    // 5. Typing an API key then switching preset OR switching to Custom mode wipes and re-masks secret.
    let secret_input = panel.read_with(&cx, |panel, _| panel.secret_input());
    cx.update(|window, cx| {
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert("sk-groq-secret-before-switch", window, cx);
        });
        filter_input.update(cx, |input, cx| input.set_value("openai", window, cx));
        window.render_frame(cx);
        window.click("models-catalog-preset-openai", cx);
    });
    settle(&mut cx);
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));

    cx.update(|window, cx| {
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert("sk-openai-secret-before-mode-switch", window, cx);
        });
        window.render_frame(cx);
        window.click("models-add-mode-custom", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.add_mode()),
        AddProviderMode::Custom
    );
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));

    // 6. Switch back to Built-in catalog, enable `openai` with a key -> moves into left rail.
    cx.update(|window, cx| {
        window.click("models-add-mode-catalog", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        secret_input.update(cx, |input, cx| {
            input.set_value("sk-openai-enabled-key", window, cx);
        });
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);

    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.selected_section().clone()),
        NavSection::Provider("openai".to_owned())
    );
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "openai")
    );
    assert!(
        !panel
            .read_with(&cx, |panel, _| panel.dormant_catalog_provider_ids())
            .iter()
            .any(|id| id == "openai")
    );
    assert_eq!(
        backend.state.borrow().saved_credentials.as_slice(),
        &[(
            "OPENAI_API_KEY".to_owned(),
            "sk-openai-enabled-key".to_owned()
        )]
    );

    // 7. Directly click `Remove provider` WITHOUT clicking `Clear key` first:
    //    must unset the unshared file-backed `OPENAI_API_KEY` alongside the settings entry
    //    so the built-in preset cleanly leaves the left rail and returns to `Built-in catalog`.
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.current_remove_hint_for_test())
            .is_some_and(|hint| hint.contains("OPENAI_API_KEY")),
        "remove hint must truthfully mention the unshared saved API key being removed"
    );
    cx.update(|window, cx| {
        assert!(window.try_find("models-credential-summary").is_some());
        assert!(window.try_find("models-remove-provider").is_some());
        assert!(window.try_find("models-remove-hint").is_some());
        window.click("models-remove-provider", cx);
        window.render_frame(cx);
        window.click("models-remove-confirm", cx);
    });
    settle(&mut cx);

    assert_eq!(
        backend.state.borrow().unset_credentials.as_slice(),
        &["OPENAI_API_KEY".to_owned()],
        "removing a provider with an unshared file-backed credential must unset that credential"
    );
    assert!(
        !panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "openai"),
        "removed built-in preset must leave the configured left rail"
    );
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.dormant_catalog_provider_ids())
            .iter()
            .any(|id| id == "openai"),
        "removed built-in preset must return to dormant catalog presets"
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Covers env-backed and shared-credential removal semantics end to end.
fn models_settings_remove_provider_preserves_env_and_shared_credentials(cx: &mut TestAppContext) {
    use serde_json::json;

    let mut snapshot = models_settings_test_support::sample_models_snapshot_with_catalog(true);
    // Explicitly configure:
    // - env-backed catalog preset `anthropic` (`ANTHROPIC_API_KEY` from env),
    // - shared-key catalog preset `deepseek` (`DEEPSEEK_API_KEY` shared with `deepseek-official`),
    // - custom provider `beta-mirror` (`BETA_API_KEY` shared with `beta`).
    let pi_ai = snapshot
        .settings
        .namespaces
        .iter_mut()
        .find(|ns| ns.ns == "llm-pi-ai")
        .expect("llm-pi-ai");
    for layer in [Some(&mut pi_ai.value), pi_ai.user.as_mut()]
        .into_iter()
        .flatten()
    {
        let providers = layer["providers"].as_object_mut().expect("providers map");
        providers.insert(
            "anthropic".to_owned(),
            json!({ "baseURL": "https://proxy.anthropic.example" }),
        );
        providers.insert(
            "deepseek".to_owned(),
            json!({ "apiKeyEnv": "DEEPSEEK_API_KEY" }),
        );
        providers.insert(
            "beta-mirror".to_owned(),
            json!({
                "displayName": "Beta Mirror",
                "apiKeyEnv": "BETA_API_KEY",
                "baseURL": "https://beta-mirror.example/v1",
                "api": "openai-completions",
                "models": [{ "id": "beta-m1", "name": "Beta Mirror One" }]
            }),
        );
    }
    snapshot
        .providers
        .push(metis::client::ConfigurableProvider {
            provider: "beta-mirror".to_owned(),
            display_name: "Beta Mirror".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "beta-mirror".to_owned()],
            declared: Some(true),
            default_base_url: None,
            native_auth: None,
            base_url_env: Vec::new(),
            error: None,
        });

    let backend = models_settings_test_support::MockModelsBackend::new(snapshot);
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");

    // 1. Removing env-backed catalog preset `anthropic` must return it to `Built-in catalog`
    //    while preserving `ANTHROPIC_API_KEY`.
    cx.update(|window, cx| {
        window.click("models-nav-provider-anthropic", cx);
    });
    settle(&mut cx);
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.current_remove_hint_for_test())
            .is_some_and(|hint| {
                hint.contains("built-in catalog")
                    && hint.contains("Environment variable ANTHROPIC_API_KEY is not modified")
            }),
        "env-backed preset remove hint must state it returns to the built-in catalog without modifying env var"
    );
    cx.update(|window, cx| {
        assert!(window.try_find("models-remove-hint").is_some());
        window.click("models-remove-provider", cx);
        window.render_frame(cx);
        window.click("models-remove-confirm", cx);
    });
    settle(&mut cx);

    assert!(
        backend.state.borrow().unset_credentials.is_empty(),
        "env-backed credential must not be unset via Host credentials API"
    );
    assert!(
        !panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "anthropic"),
        "removed env-backed preset must leave the left rail"
    );
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.dormant_catalog_provider_ids())
            .iter()
            .any(|id| id == "anthropic"),
        "removed env-backed preset must return to Built-in catalog"
    );
    assert!(
        panel
            .read_with(&cx, |panel, _| panel
                .banner_text_for_test()
                .map(str::to_owned))
            .is_some_and(|banner| {
                banner.contains("returned to the built-in catalog")
                    && banner.contains("environment variable ANTHROPIC_API_KEY was not modified")
            }),
        "success notice must report preset returned to built-in catalog while keeping env var"
    );
    cx.update(|window, _| {
        assert!(window.try_find("models-settings-success-notice").is_some());
    });

    // 2. Removing shared-key catalog preset `deepseek` (`llm-pi-ai`) must return it to
    //    `Built-in catalog` while keeping `DEEPSEEK_API_KEY` for `deepseek-official`.
    cx.update(|window, cx| {
        window.click("models-nav-provider-deepseek", cx);
    });
    settle(&mut cx);
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.current_remove_hint_for_test())
            .is_some_and(|hint| {
                hint.contains("built-in catalog")
                    && hint.contains("Shared API key DEEPSEEK_API_KEY will be kept")
            }),
        "shared-key catalog preset remove hint must state it returns to the built-in catalog while keeping shared key"
    );
    cx.update(|window, cx| {
        assert!(window.try_find("models-remove-hint").is_some());
        window.click("models-remove-provider", cx);
        window.render_frame(cx);
        window.click("models-remove-confirm", cx);
    });
    settle(&mut cx);

    assert!(
        backend.state.borrow().unset_credentials.is_empty(),
        "shared DEEPSEEK_API_KEY must not be unset while deepseek-official uses it"
    );
    assert!(
        !panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "deepseek"),
        "removed shared-key catalog preset must leave the left rail"
    );
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.dormant_catalog_provider_ids())
            .iter()
            .any(|id| id == "deepseek"),
        "removed shared-key catalog preset must return to Built-in catalog"
    );
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "deepseek-official"),
        "deepseek-official sharing DEEPSEEK_API_KEY must stay configured"
    );
    assert!(
        panel
            .read_with(&cx, |panel, _| panel
                .banner_text_for_test()
                .map(str::to_owned))
            .is_some_and(|banner| {
                banner.contains("returned to the built-in catalog")
                    && banner.contains("shared API key DEEPSEEK_API_KEY was kept")
            }),
        "success notice must report shared-key catalog preset returned to built-in catalog"
    );

    // 3. Removing custom provider `beta-mirror` whose `BETA_API_KEY` is shared with `beta`
    //    must NOT unset `BETA_API_KEY`.
    cx.update(|window, cx| {
        window.click("models-nav-provider-beta-mirror", cx);
    });
    settle(&mut cx);
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.current_remove_hint_for_test())
            .is_some_and(|hint| hint.contains("Shared API key BETA_API_KEY")),
        "shared-credential provider remove hint must state shared key will be kept"
    );
    cx.update(|window, cx| {
        assert!(window.try_find("models-remove-hint").is_some());
        window.click("models-remove-provider", cx);
        window.render_frame(cx);
        window.click("models-remove-confirm", cx);
    });
    settle(&mut cx);

    assert!(
        backend.state.borrow().unset_credentials.is_empty(),
        "shared file-backed credential must not be unset while another configured provider uses it"
    );
    assert!(
        !panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "beta-mirror"),
        "removed custom provider must leave left rail"
    );
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "beta"),
        "peer provider sharing BETA_API_KEY must stay configured"
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Covers pure-OAuth exclusion/rejection/configured safety, nativeAuth ref resolution, and baseURLEnv surfacing.
fn models_settings_native_auth_pure_oauth_and_base_url_env(cx: &mut TestAppContext) {
    use metis::client::{ConfigurableProvider, NativeAuth};
    use serde_json::json;

    let mut snapshot = models_settings_test_support::sample_models_snapshot(true);
    snapshot.providers.extend([
        ConfigurableProvider {
            provider: "openai-codex".to_owned(),
            display_name: "OpenAI Codex".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "openai-codex".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://chatgpt.com/backend-api".to_owned()),
            native_auth: Some(NativeAuth {
                env: Vec::new(),
                oauth: true,
            }),
            base_url_env: Vec::new(),
            error: None,
        },
        ConfigurableProvider {
            provider: "anthropic".to_owned(),
            display_name: "Anthropic".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "anthropic".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://api.anthropic.com".to_owned()),
            native_auth: Some(NativeAuth {
                env: vec![
                    "ANTHROPIC_AUTH_TOKEN".to_owned(),
                    "ANTHROPIC_OAUTH_TOKEN".to_owned(),
                    "ANTHROPIC_API_KEY".to_owned(),
                ],
                oauth: true,
            }),
            base_url_env: Vec::new(),
            error: None,
        },
        ConfigurableProvider {
            provider: "google".to_owned(),
            display_name: "Google Gemini".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "google".to_owned()],
            declared: Some(false),
            default_base_url: Some("https://generativelanguage.googleapis.com".to_owned()),
            native_auth: Some(NativeAuth {
                env: vec!["GEMINI_API_KEY".to_owned()],
                oauth: false,
            }),
            base_url_env: Vec::new(),
            error: None,
        },
        ConfigurableProvider {
            provider: "amazon-bedrock".to_owned(),
            display_name: "Amazon Bedrock".to_owned(),
            settings_ns: "llm-pi-ai".to_owned(),
            settings_path: vec!["providers".to_owned(), "amazon-bedrock".to_owned()],
            declared: Some(false),
            default_base_url: None,
            native_auth: Some(NativeAuth {
                env: vec![
                    "AWS_BEARER_TOKEN_BEDROCK".to_owned(),
                    "AWS_ACCESS_KEY_ID".to_owned(),
                    "AWS_SECRET_ACCESS_KEY".to_owned(),
                    "AWS_REGION".to_owned(),
                ],
                oauth: false,
            }),
            base_url_env: vec!["AWS_REGION".to_owned(), "AWS_DEFAULT_REGION".to_owned()],
            error: None,
        },
    ]);

    let backend = models_settings_test_support::MockModelsBackend::new(snapshot);
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);
    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");

    // 1. Pure-OAuth `openai-codex` is excluded from Built-in catalog; hybrid `anthropic`,
    //    `google`, and `amazon-bedrock` remain present.
    let dormant_ids = panel.read_with(&cx, |panel, _| panel.dormant_catalog_provider_ids());
    assert!(
        !dormant_ids.iter().any(|id| id == "openai-codex"),
        "pure-OAuth openai-codex must be excluded from Built-in catalog: {dormant_ids:?}"
    );
    for expected in ["anthropic", "google", "amazon-bedrock"] {
        assert!(
            dormant_ids.iter().any(|id| id == expected),
            "expected {expected} in Built-in catalog: {dormant_ids:?}"
        );
    }

    // 2. Open `+ Add provider` -> `Built-in catalog`:
    //    - `google` resolves `GEMINI_API_KEY` (not `GOOGLE_API_KEY`).
    //    - `amazon-bedrock` matches `AWS_REGION` filter, surfaces `Endpoint env`,
    //      resolves `AWS_BEARER_TOKEN_BEDROCK`, and renders multi-env companion hint.
    cx.update(|window, cx| {
        window.click("models-nav-add-provider", cx);
    });
    settle(&mut cx);
    let filter_input = panel.read_with(&cx, |panel, _| panel.catalog_filter_input());

    cx.update(|window, cx| {
        assert!(
            window
                .try_find("models-catalog-preset-openai-codex")
                .is_none()
        );
        window.click("models-catalog-preset-google", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(
            &cx,
            super::models_settings::ModelsSettingsPanel::live_credential_ref_for_test,
        ),
        Some("GEMINI_API_KEY".to_owned())
    );
    cx.update(|window, _| {
        assert!(window.try_find("models-credential-companion-env").is_none());
    });

    cx.update(|window, cx| {
        filter_input.update(cx, |input, cx| input.set_value("AWS_REGION", window, cx));
        window.render_frame(cx);
        let bedrock_row = window.find("models-catalog-preset-amazon-bedrock");
        assert!(
            bedrock_row
                .label()
                .is_some_and(|label| label.contains("Endpoint env: AWS_REGION, AWS_DEFAULT_REGION")),
            "catalog preset row must surface Endpoint env when defaultBaseURL is absent"
        );
        window.click("models-catalog-preset-amazon-bedrock", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(
            &cx,
            super::models_settings::ModelsSettingsPanel::live_credential_ref_for_test,
        ),
        Some("AWS_BEARER_TOKEN_BEDROCK".to_owned())
    );
    assert_eq!(
        panel.read_with(
            &cx,
            super::models_settings::ModelsSettingsPanel::current_endpoint_for_test,
        ),
        Some(("Endpoint env", "AWS_REGION, AWS_DEFAULT_REGION".to_owned()))
    );
    cx.update(|window, _| {
        assert!(
            window
                .try_find("models-catalog-selected-endpoint")
                .is_some()
        );
        assert!(
            window.try_find("models-credential-companion-env").is_some(),
            "multi-env provider must render companion native env hint"
        );
    });

    // 3. Switching to Custom provider mode and entering `openai-codex` must show an
    //    OAuth-unsupported validation error instead of claiming it is in Built-in catalog.
    cx.update(|window, cx| {
        window.click("models-add-mode-custom", cx);
    });
    settle(&mut cx);
    let id_input = panel
        .read_with(&cx, |panel, _| panel.provider_id_input())
        .expect("provider id input");
    cx.update(|window, cx| {
        id_input.update(cx, |input, cx| input.set_value("openai-codex", window, cx));
        window.render_frame(cx);
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);
    let err = panel
        .read_with(&cx, |panel, _| {
            panel
                .provider_field_error_for_test("__provider_id__")
                .map(str::to_owned)
        })
        .expect("validation error on openai-codex");
    assert!(
        err.contains("OAuth") && err.contains("not supported"),
        "expected OAuth-unsupported validation error, got: {err}"
    );
    assert!(
        !err.contains("Enable it from Built-in catalog"),
        "must not tell user to enable filtered pure-OAuth preset from catalog: {err}"
    );

    // 4. Simulate a user who already configured `openai-codex` in `cordis.patch.yml`:
    //    must stay visible in the left rail, show calm OAuth-unsupported notice instead of
    //    a bogus `OPENAI_CODEX_API_KEY` password input, and remain removable.
    {
        let mut state = backend.state.borrow_mut();
        let pi_ai = state
            .snapshot
            .settings
            .namespaces
            .iter_mut()
            .find(|ns| ns.ns == "llm-pi-ai")
            .expect("llm-pi-ai");
        pi_ai.value["providers"]["openai-codex"] = json!({});
        if let Some(user) = pi_ai.user.as_mut() {
            user["providers"]["openai-codex"] = json!({});
        }
    }
    cx.update(|window, cx| {
        window.click("models-settings-discard", cx);
        window.render_frame(cx);
        panel.update(cx, |panel, cx| {
            panel.reload_snapshot(window, cx);
        });
    });
    settle(&mut cx);
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "openai-codex"),
        "already-configured pure-OAuth preset must remain visible in left rail"
    );
    cx.update(|window, cx| {
        window.click("models-nav-provider-openai-codex", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(
            &cx,
            super::models_settings::ModelsSettingsPanel::live_credential_ref_for_test,
        ),
        None,
        "configured pure-OAuth preset without explicit apiKeyEnv must not invent OPENAI_CODEX_API_KEY"
    );
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel.current_remove_hint_for_test()),
        Some("Remove this provider entry from Host settings.".to_owned()),
        "configured pure-OAuth preset removal hint must not claim it returns to built-in catalog"
    );
    // Typing an explicit `apiKeyEnv` reveals the secret input; clearing `apiKeyEnv` back to empty
    // must wipe/re-mask the hidden secret draft and leave `has_unsaved_changes` false.
    let api_key_env_input = panel
        .read_with(&cx, |panel, _| panel.provider_field_input("apiKeyEnv"))
        .expect("apiKeyEnv input");
    let secret_input = panel.read_with(&cx, |panel, _| panel.secret_input());
    cx.update(|window, cx| {
        api_key_env_input.update(cx, |input, cx| {
            input.set_value("CUSTOM_CODEX_KEY", window, cx);
        });
        window.render_frame(cx);
        assert!(window.try_find("models-credential-input").is_some());
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.set_value("sk-codex-temp-secret", window, cx);
        });
        window.render_frame(cx);
    });
    assert!(panel.read_with(
        &cx,
        super::models_settings::ModelsSettingsPanel::has_unsaved_changes,
    ));
    cx.update(|window, cx| {
        api_key_env_input.update(cx, |input, cx| input.set_value("", window, cx));
        window.render_frame(cx);
    });
    assert_eq!(
        panel.read_with(
            &cx,
            super::models_settings::ModelsSettingsPanel::live_credential_ref_for_test,
        ),
        None
    );
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(!panel.read_with(
        &cx,
        super::models_settings::ModelsSettingsPanel::has_unsaved_changes,
    ));

    cx.update(|window, cx| {
        assert!(
            window
                .try_find("models-credential-oauth-unsupported")
                .is_some(),
            "configured pure-OAuth preset must show calm unsupported-OAuth notice"
        );
        assert!(
            window.try_find("models-credential-input").is_none(),
            "configured pure-OAuth preset must not render a bogus API key input"
        );
        assert!(window.try_find("models-remove-provider").is_some());
        window.click("models-remove-provider", cx);
        window.render_frame(cx);
        window.click("models-remove-confirm", cx);
    });
    settle(&mut cx);
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel
            .banner_text_for_test()
            .map(str::to_owned)),
        Some("Provider removed.".to_owned()),
        "removing pure-OAuth preset must report plain removal rather than returning to catalog"
    );
    assert!(
        !panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "openai-codex"),
        "configured pure-OAuth preset must be removable"
    );
    assert!(
        backend.state.borrow().unset_credentials.is_empty(),
        "removing pure-OAuth preset must not unset any credential"
    );
}

#[gpui_kit::test]
fn models_settings_catalog_preset_preserves_multi_env_native_auth_on_enable(
    cx: &mut TestAppContext,
) {
    use metis::client::{ConfigurableProvider, CredentialInfo, NativeAuth};

    let mut snapshot = models_settings_test_support::sample_models_snapshot(true);
    snapshot.providers.push(ConfigurableProvider {
        provider: "anthropic".to_owned(),
        display_name: "Anthropic".to_owned(),
        settings_ns: "llm-pi-ai".to_owned(),
        settings_path: vec!["providers".to_owned(), "anthropic".to_owned()],
        declared: Some(false),
        default_base_url: Some("https://api.anthropic.com".to_owned()),
        native_auth: Some(NativeAuth {
            env: vec![
                "ANTHROPIC_AUTH_TOKEN".to_owned(),
                "ANTHROPIC_OAUTH_TOKEN".to_owned(),
                "ANTHROPIC_API_KEY".to_owned(),
            ],
            oauth: true,
        }),
        base_url_env: Vec::new(),
        error: None,
    });
    // Only the companion env var `ANTHROPIC_AUTH_TOKEN` is configured; primary `ANTHROPIC_API_KEY` is unset.
    snapshot.credentials.insert(
        "ANTHROPIC_API_KEY".to_owned(),
        CredentialInfo {
            configured: false,
            source: None,
            writable: true,
            masked: None,
        },
    );
    snapshot.credentials.insert(
        "ANTHROPIC_AUTH_TOKEN".to_owned(),
        CredentialInfo {
            configured: true,
            source: Some("env".to_owned()),
            writable: true,
            masked: Some("sk-ant-••••auth".to_owned()),
        },
    );

    let backend = models_settings_test_support::MockModelsBackend::new(snapshot);
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);
    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");

    // Enable `anthropic` from Built-in catalog without typing a new secret or explicit `apiKeyEnv`.
    cx.update(|window, cx| {
        window.click("models-nav-add-provider", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        window.click("models-catalog-preset-anthropic", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        window.click("models-settings-save", cx);
    });
    settle(&mut cx);

    // Persisted entry must NOT pin `apiKeyEnv`, so Host keeps its multi-env native auth chain.
    {
        let state = backend.state.borrow();
        let pi_ai = state
            .snapshot
            .settings
            .namespaces
            .iter()
            .find(|ns| ns.ns == "llm-pi-ai")
            .expect("llm-pi-ai");
        let entry = pi_ai.value["providers"]["anthropic"]
            .as_object()
            .expect("anthropic persisted as object");
        assert!(
            !entry.contains_key("apiKeyEnv"),
            "enabling multi-env catalog preset without typing a secret must not pin apiKeyEnv: {entry:?}"
        );
        assert_eq!(state.saved_credentials, Vec::new());
    }

    assert!(
        panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "anthropic")
    );
    cx.update(|window, _| {
        assert_eq!(
            window.find("models-nav-provider-anthropic").label(),
            Some("Anthropic (Env)"),
            "multi-env catalog preset with companion env var set must render Env instead of Key missing"
        );
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Exercises inline Save key, Replace+Escape two-step cancel, Replace+Enter, and Catalog+Enter.
fn models_settings_secret_input_enter_and_inline_save_key_confirm_and_wipe(
    cx: &mut TestAppContext,
) {
    let backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot_with_catalog(true),
    );
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    view.update(&mut cx, |view, _| {
        view.set_models_settings_backend_for_test(Some(Rc::new(backend.clone())));
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.activate_window();
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);

    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel open");
    let secret_input = panel.read_with(&cx, |panel, _| panel.secret_input());

    // 1. Existing provider without a saved key: inline `Save key` confirms & wipes the secret
    //    without rewriting `cordis.patch.yml`.
    cx.update(|window, cx| {
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.try_find("models-credential-input").is_some());
        assert_eq!(window.find("models-credential-save").disabled(), Some(true));
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert("sk-alpha-inline-1111", window, cx);
        });
        window.render_frame(cx);
        assert_ne!(window.find("models-credential-save").disabled(), Some(true));
        window.click("models-credential-save", cx);
    });
    settle(&mut cx);
    assert_eq!(
        backend.state.borrow().saved_credentials.as_slice(),
        &[(
            "ALPHA_API_KEY".to_owned(),
            "sk-alpha-inline-1111".to_owned()
        )]
    );
    assert!(
        backend.state.borrow().mutated_ops.is_empty()
            && backend.state.borrow().updated_patches.is_empty(),
        "inline Save key on an unmodified existing provider must only write credentials"
    );
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));
    assert_eq!(
        panel.read_with(&cx, |panel, _| panel
            .banner_text_for_test()
            .map(str::to_owned)),
        Some("API key saved.".to_owned())
    );
    cx.update(|window, _| {
        assert!(window.try_find("models-credential-summary").is_some());
        assert!(window.try_find("models-credential-input").is_none());
    });

    // 2. Replace key + Escape exits replacement mode and wipes draft WITHOUT closing the Sheet;
    //    a second Escape closes the Sheet and restores entry focus.
    cx.update(|window, cx| {
        window.click("models-credential-replace", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.try_find("models-credential-input").is_some());
        assert!(window.try_find("models-credential-save").is_some());
        assert!(
            window
                .try_find("models-credential-cancel-replace")
                .is_some()
        );
        let focus = secret_input.focus_handle(cx);
        window.focus(&focus, cx);
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert("sk-alpha-aborted-2222", window, cx);
        });
        window.render_frame(cx);
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert!(
        view.read_with(&cx, |view, _| view.models_settings_panel().is_some()),
        "first Escape in replace mode must keep Sheet open"
    );
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));
    cx.update(|window, cx| {
        assert!(window.try_find("models-credential-summary").is_some());
        assert!(window.try_find("models-credential-input").is_none());
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert!(
        view.read_with(&cx, |view, _| view.models_settings_panel().is_none()),
        "second Escape must close the Sheet"
    );
    cx.update(|window, _| {
        assert_eq!(window.find("models-settings-entry").focused(), Some(true));
    });

    // Reopen Sheet for Enter confirmation checks.
    cx.update(|window, cx| {
        window.click("models-settings-entry", cx);
    });
    models_settings_test_support::settle_sheet(&mut cx);
    let panel = view
        .read_with(&cx, |view, _| view.models_settings_panel())
        .expect("panel reopened");
    let secret_input = panel.read_with(&cx, |panel, _| panel.secret_input());

    // 3. Replace key + typing a new key + Enter saves the replacement key and wipes the input.
    cx.update(|window, cx| {
        window.click("models-nav-provider-alpha", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        window.click("models-credential-replace", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        let focus = secret_input.focus_handle(cx);
        window.focus(&focus, cx);
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert("sk-alpha-enter-3333", window, cx);
        });
        window.render_frame(cx);
        window.press("enter", cx);
    });
    settle(&mut cx);
    assert_eq!(
        backend.state.borrow().saved_credentials.last(),
        Some(&("ALPHA_API_KEY".to_owned(), "sk-alpha-enter-3333".to_owned()))
    );
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));
    cx.update(|window, _| {
        assert!(window.try_find("models-credential-summary").is_some());
    });

    // 4. Built-in catalog preset + typing an API key + Enter enables the provider and saves key.
    cx.update(|window, cx| {
        window.click("models-nav-add-provider", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        window.click("models-catalog-preset-openai", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.try_find("models-credential-enable").is_some());
        let focus = secret_input.focus_handle(cx);
        window.focus(&focus, cx);
        secret_input.update(cx, |input, cx| {
            input.set_masked(false, window, cx);
            input.insert("sk-openai-enter-4444", window, cx);
        });
        window.render_frame(cx);
        window.press("enter", cx);
    });
    settle(&mut cx);
    assert_eq!(
        backend.state.borrow().saved_credentials.last(),
        Some(&(
            "OPENAI_API_KEY".to_owned(),
            "sk-openai-enter-4444".to_owned()
        ))
    );
    assert!(
        panel
            .read_with(&cx, |panel, _| panel.configured_provider_ids())
            .iter()
            .any(|id| id == "openai"),
        "Enter in catalog preset secret input must enable the preset"
    );
    assert!(secret_input.read_with(&cx, |input, _| input.presentation().is_masked()));
    assert!(secret_input.read_with(&cx, |input, _| input.value().is_empty()));
    cx.update(|window, _| {
        assert!(window.try_find("models-credential-summary").is_some());
    });
}

fn label_text_in(
    window: &mut gpui_kit::Window,
    id: impl Into<gpui_kit::ElementId>,
) -> Option<String> {
    let bounds = window.try_find(id)?.bounds();
    test_support::texts(window).into_iter().find_map(|item| {
        let b = item.bounds();
        let inside = b.origin.x >= bounds.origin.x - px(1.)
            && b.origin.y >= bounds.origin.y - px(1.)
            && b.right() <= bounds.right() + px(1.)
            && b.bottom() <= bounds.bottom() + px(1.);
        inside.then(|| item.text().to_owned())
    })
}

fn sample_user_question_projection(
    event_id: &str,
    questions: Vec<metis::client::UserQuestionItem>,
    wait: Option<metis::client::UserQuestionWait>,
    lifecycle: super::host_projection::UserQuestionLifecycle,
) -> super::host_projection::UserQuestionProjection {
    super::host_projection::UserQuestionProjection {
        event_id: event_id.to_owned(),
        client_id: "client-1".to_owned(),
        generation: 1,
        questions,
        wait,
        lifecycle,
    }
}

fn set_question_custom_text(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    question_id: &str,
    text: &str,
) {
    let custom_input = view
        .read_with(cx, |view, cx| {
            view.composer
                .as_ref()
                .expect("Composer")
                .read(cx)
                .question_custom_input(question_id)
        })
        .expect("question custom input");
    cx.update(|window, cx| {
        custom_input.update(cx, |input, cx| input.set_value(text, window, cx));
    });
    settle(cx);
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn user_question_single_multi_freetext_step_navigation_and_submit(cx: &mut TestAppContext) {
    use metis::client::{
        UserQuestionAnswer, UserQuestionItem, UserQuestionOption, UserQuestionOutcome,
    };

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let recorded: Rc<RefCell<Vec<(SessionKey, String, UserQuestionOutcome)>>> = Rc::default();
    let recorded_hook = Rc::clone(&recorded);
    view.update(&mut cx, |view, _| {
        view.set_user_question_handler_for_test(Some(Rc::new(RefCell::new(
            move |session, event_id, outcome| {
                recorded_hook
                    .borrow_mut()
                    .push((session, event_id, outcome));
                EffectResult::Recorded
            },
        ))));
    });

    let batch = sample_user_question_projection(
        "evt-batch-1",
        vec![
            UserQuestionItem {
                id: "q-env".to_owned(),
                question: "Choose deployment environment".to_owned(),
                header: Some("Deploy".to_owned()),
                detail: None,
                options: vec![
                    UserQuestionOption {
                        label: "Staging".to_owned(),
                        description: Some("Roll out to staging first".to_owned()),
                    },
                    UserQuestionOption {
                        label: "Production".to_owned(),
                        description: Some("Deploy directly".to_owned()),
                    },
                ],
                multi_select: false,
                intent: None,
            },
            UserQuestionItem {
                id: "q-checks".to_owned(),
                question: "Select verification suites".to_owned(),
                header: Some("Checks".to_owned()),
                detail: None,
                options: vec![
                    UserQuestionOption {
                        label: "Unit".to_owned(),
                        description: None,
                    },
                    UserQuestionOption {
                        label: "Lint".to_owned(),
                        description: None,
                    },
                ],
                multi_select: true,
                intent: None,
            },
            UserQuestionItem {
                id: "q-notes".to_owned(),
                question: "Release notes for operator".to_owned(),
                header: Some("Notes".to_owned()),
                detail: None,
                options: Vec::new(),
                multi_select: false,
                intent: None,
            },
            UserQuestionItem {
                id: "q-extra".to_owned(),
                question: "Optional tag".to_owned(),
                header: Some("Tag".to_owned()),
                detail: None,
                options: vec![UserQuestionOption {
                    label: "Canary".to_owned(),
                    description: None,
                }],
                multi_select: false,
                intent: None,
            },
        ],
        None,
        super::host_projection::UserQuestionLifecycle::Pending,
    );

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&session("one"), Some(batch), window, cx);
        });
    });
    settle(&mut cx);

    // Step 1 / 4: single-select option 0 ("Staging").
    cx.update(|window, cx| {
        assert!(window.try_find("question-dock").is_some());
        assert_eq!(
            label_text_in(window, "question-dock-step").as_deref(),
            Some("1 / 4")
        );
        assert_eq!(window.find("question-submit").disabled(), Some(true));
        window.click("question-option-0", cx);
    });
    settle(&mut cx);

    // Session switch must hide Session one's dock without leaking or clearing its draft.
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("question-dock").is_none(),
            "Session two has no active question"
        );
    });
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("one"), window, cx));
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-step").as_deref(),
            Some("1 / 4")
        );
        assert_eq!(
            label_text_in(window, "question-option-0").as_deref(),
            Some("[x]")
        );
        assert_ne!(window.find("question-submit").disabled(), Some(true));
        window.click("question-submit", cx);
    });
    settle(&mut cx);

    // Step 2 / 4: multi-select both options + "Other" custom text.
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-step").as_deref(),
            Some("2 / 4")
        );
        window.click("question-option-1", cx);
        window.click("question-option-0", cx);
    });
    settle(&mut cx);
    set_question_custom_text(&mut cx, &view, "q-checks", "plus smoke");

    // Step back to 1 / 4 and forward to verify drafts survive step navigation.
    cx.update(|window, cx| window.click("question-prev", cx));
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-step").as_deref(),
            Some("1 / 4")
        );
        assert_eq!(
            label_text_in(window, "question-option-0").as_deref(),
            Some("[x]")
        );
        window.click("question-submit", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-step").as_deref(),
            Some("2 / 4")
        );
        assert_eq!(
            label_text_in(window, "question-option-0").as_deref(),
            Some("[x]")
        );
        assert_eq!(
            label_text_in(window, "question-option-1").as_deref(),
            Some("[x]")
        );
        window.click("question-submit", cx);
    });
    settle(&mut cx);

    // Step 3 / 4: free-text question.
    cx.update(|window, _| {
        assert_eq!(
            label_text_in(window, "question-dock-step").as_deref(),
            Some("3 / 4")
        );
        assert!(window.try_find("question-freetext-input").is_some());
        assert_eq!(window.find("question-submit").disabled(), Some(true));
    });
    set_question_custom_text(&mut cx, &view, "q-notes", "Ship after QA");
    cx.update(|window, cx| {
        assert_ne!(window.find("question-submit").disabled(), Some(true));
        window.click("question-submit", cx);
    });
    settle(&mut cx);

    // Step 4 / 4: explicitly skip the final question (submits selected: [], custom: None).
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-step").as_deref(),
            Some("4 / 4")
        );
        assert_eq!(
            window.find("question-submit").label(),
            Some("Submit answers")
        );
        window.click("question-skip", cx);
    });
    settle(&mut cx);

    let outcomes = recorded.borrow();
    assert_eq!(outcomes.len(), 1);
    assert_eq!(outcomes[0].0, session("one"));
    assert_eq!(outcomes[0].1, "evt-batch-1");
    assert_eq!(
        outcomes[0].2,
        UserQuestionOutcome::Answered {
            answers: vec![
                UserQuestionAnswer {
                    id: "q-env".to_owned(),
                    selected: vec!["Staging".to_owned()],
                    custom: None,
                },
                UserQuestionAnswer {
                    id: "q-checks".to_owned(),
                    selected: vec!["Unit".to_owned(), "Lint".to_owned()],
                    custom: Some("plus smoke".to_owned()),
                },
                UserQuestionAnswer {
                    id: "q-notes".to_owned(),
                    selected: Vec::new(),
                    custom: Some("Ship after QA".to_owned()),
                },
                UserQuestionAnswer {
                    id: "q-extra".to_owned(),
                    selected: Vec::new(),
                    custom: None,
                },
            ],
        }
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn user_question_cancel_sends_ask_cancelled_and_preserves_focus_rules(cx: &mut TestAppContext) {
    use metis::client::{
        UserQuestionErrorCode, UserQuestionItem, UserQuestionOption, UserQuestionOutcome,
        UserQuestionWait,
    };

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let recorded: Rc<RefCell<Vec<(SessionKey, String, UserQuestionOutcome)>>> = Rc::default();
    let recorded_hook = Rc::clone(&recorded);
    view.update(&mut cx, |view, _| {
        view.set_user_question_handler_for_test(Some(Rc::new(RefCell::new(
            move |session, event_id, outcome| {
                recorded_hook
                    .borrow_mut()
                    .push((session, event_id, outcome));
                EffectResult::Recorded
            },
        ))));
    });

    // Focus Composer with a draft and selection before any question arrives (STA-06).
    set_draft(&mut cx, &view, "keep this draft", 2..7);
    let composer_input = input(&view, &cx);

    let timed_question = sample_user_question_projection(
        "evt-timed-1",
        vec![UserQuestionItem {
            id: "q-1".to_owned(),
            question: "Proceed with cleanup?".to_owned(),
            header: Some("Cleanup".to_owned()),
            detail: None,
            options: vec![UserQuestionOption {
                label: "Proceed".to_owned(),
                description: None,
            }],
            multi_select: false,
            intent: None,
        }],
        Some(UserQuestionWait {
            call_id: "call-timed".to_owned(),
            timed: true,
        }),
        super::host_projection::UserQuestionLifecycle::Pending,
    );

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&session("one"), Some(timed_question), window, cx);
        });
    });
    settle(&mut cx);

    // Arrival must NEVER steal focus, draft, or text selection from Composer (STA-06).
    assert_eq!(
        composer_input.read_with(&cx, |input, _| input.value()),
        "keep this draft"
    );
    assert_eq!(
        composer_input.read_with(&cx, |input, _| input.selected_range()),
        2..7
    );
    cx.update(|window, cx| {
        assert!(
            composer_input.read(cx).focus_handle(cx).is_focused(window),
            "question arrival must not steal focus from Composer"
        );
        assert!(window.try_find("question-timed-notice").is_some());
        assert!(window.try_find("question-delegate").is_some());
        window.click("question-delegate", cx);
    });
    settle(&mut cx);
    assert_eq!(recorded.borrow().len(), 1);
    assert_eq!(recorded.borrow()[0].2, UserQuestionOutcome::Delegate);

    // Next question: click Cancel -> sends ASK_CANCELLED, and removing a focused dock restores Composer (STA-05).
    let cancel_question = sample_user_question_projection(
        "evt-cancel-2",
        vec![UserQuestionItem {
            id: "q-cancel".to_owned(),
            question: "Confirm overwrite?".to_owned(),
            header: None,
            detail: None,
            options: vec![UserQuestionOption {
                label: "Overwrite".to_owned(),
                description: None,
            }],
            multi_select: false,
            intent: None,
        }],
        None,
        super::host_projection::UserQuestionLifecycle::Pending,
    );
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&session("one"), Some(cancel_question), window, cx);
        });
    });
    settle(&mut cx);

    let question_focus = view.read_with(&cx, |view, cx| {
        view.composer
            .as_ref()
            .expect("Composer")
            .read(cx)
            .question_focus(cx)
    });
    cx.update(|window, cx| {
        window.focus(&question_focus, cx);
        window.render_frame(cx);
    });
    settle(&mut cx);
    assert_eq!(
        view.read_with(&cx, |view, _| view
            .controller
            .as_ref()
            .unwrap()
            .navigation
            .focus()
            .region),
        Region::Question
    );

    cx.update(|window, cx| window.click("question-cancel", cx));
    settle(&mut cx);
    assert_eq!(recorded.borrow().len(), 2);
    assert!(matches!(
        &recorded.borrow()[1].2,
        UserQuestionOutcome::Rejected {
            code: UserQuestionErrorCode::AskCancelled,
            ..
        }
    ));

    // Host settles and removes the dock while focused -> focus restores cleanly to Composer (STA-05).
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&session("one"), None, window, cx);
        });
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.try_find("question-dock").is_none());
        assert!(
            composer_input.read(cx).focus_handle(cx).is_focused(window),
            "disappearing focused QuestionDock must restore focus to Composer"
        );
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn user_question_lifecycle_states_cancelled_stale_offline_and_retryable_failure(
    cx: &mut TestAppContext,
) {
    use super::host_projection::UserQuestionLifecycle;
    use metis::client::{
        UserQuestionAnswer, UserQuestionItem, UserQuestionOption, UserQuestionOutcome,
    };

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let recorded: Rc<RefCell<Vec<(SessionKey, String, UserQuestionOutcome)>>> = Rc::default();
    let recorded_hook = Rc::clone(&recorded);
    view.update(&mut cx, |view, _| {
        view.set_user_question_handler_for_test(Some(Rc::new(RefCell::new(
            move |session, event_id, outcome| {
                recorded_hook
                    .borrow_mut()
                    .push((session, event_id, outcome));
                EffectResult::Recorded
            },
        ))));
    });

    let item = UserQuestionItem {
        id: "q-retry".to_owned(),
        question: "Provide target branch".to_owned(),
        header: Some("Branch".to_owned()),
        detail: None,
        options: vec![UserQuestionOption {
            label: "main".to_owned(),
            description: None,
        }],
        multi_select: false,
        intent: None,
    };

    let pending = sample_user_question_projection(
        "evt-retry",
        vec![item.clone()],
        None,
        UserQuestionLifecycle::Pending,
    );
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&session("one"), Some(pending), window, cx);
        });
    });
    settle(&mut cx);

    set_question_custom_text(&mut cx, &view, "q-retry", "release/v2");
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-status").as_deref(),
            Some("Pending")
        );
        window.click("question-submit", cx);
    });
    settle(&mut cx);

    // Now in Submitting: duplicate click must be blocked (STA-03).
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-status").as_deref(),
            Some("Submitting…")
        );
        assert_eq!(window.find("question-submit").label(), Some("Submitting…"));
        assert_eq!(window.find("question-submit").disabled(), Some(true));
        window.click("question-submit", cx);
    });
    settle(&mut cx);
    assert_eq!(recorded.borrow().len(), 1);

    // Transition to Failed: inline error shown AND draft text preserved for immediate retry.
    let failed = sample_user_question_projection(
        "evt-retry",
        vec![item.clone()],
        None,
        UserQuestionLifecycle::Failed {
            reason: "host temporarily busy".to_owned(),
        },
    );
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&session("one"), Some(failed), window, cx);
        });
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-status").as_deref(),
            Some("Failed")
        );
        let error_text = label_text_in(window, "question-dock-error").unwrap_or_default();
        assert!(
            error_text.contains("host temporarily busy"),
            "missing failure reason: {error_text}"
        );
        assert_ne!(window.find("question-submit").disabled(), Some(true));
        window.click("question-submit", cx);
    });
    settle(&mut cx);
    assert_eq!(recorded.borrow().len(), 2);
    assert_eq!(
        recorded.borrow()[1].2,
        UserQuestionOutcome::Answered {
            answers: vec![UserQuestionAnswer {
                id: "q-retry".to_owned(),
                selected: Vec::new(),
                custom: Some("release/v2".to_owned()),
            }],
        }
    );

    // Verify all three terminal non-answerable states show non-color status & Dismiss cleans up.
    for (event_id, lifecycle, expected_status) in [
        (
            "evt-cancelled",
            UserQuestionLifecycle::Cancelled,
            "Cancelled",
        ),
        ("evt-stale", UserQuestionLifecycle::Stale, "Stale"),
        ("evt-offline", UserQuestionLifecycle::Offline, "Offline"),
    ] {
        let terminal =
            sample_user_question_projection(event_id, vec![item.clone()], None, lifecycle);
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.set_user_question_for_test(&session("one"), Some(terminal), window, cx);
            });
        });
        settle(&mut cx);
        cx.update(|window, cx| {
            assert_eq!(
                label_text_in(window, "question-dock-status").as_deref(),
                Some(expected_status)
            );
            assert!(window.try_find("question-dock-notice").is_some());
            assert_eq!(window.find("question-submit").disabled(), Some(true));
            assert_eq!(window.find("question-cancel").disabled(), Some(true));
            assert_ne!(window.find("question-dismiss").disabled(), Some(true));
            window.click("question-dismiss", cx);
        });
        settle(&mut cx);
        cx.update(|window, _| {
            assert!(
                window.try_find("question-dock").is_none(),
                "Dismiss must clear {expected_status} question dock"
            );
        });
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn user_question_plan_review_and_approval_intent_and_queue_blocking(cx: &mut TestAppContext) {
    use super::host_projection::UserQuestionLifecycle;
    use metis::client::{
        UserQuestionAnswer, UserQuestionIntent, UserQuestionItem, UserQuestionOption,
        UserQuestionOutcome,
    };

    let (handle, view, intents) = open_preview(cx, queued_running_preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let recorded: Rc<RefCell<Vec<(SessionKey, String, UserQuestionOutcome)>>> = Rc::default();
    let recorded_hook = Rc::clone(&recorded);
    view.update(&mut cx, |view, _| {
        view.set_user_question_handler_for_test(Some(Rc::new(RefCell::new(
            move |session, event_id, outcome| {
                recorded_hook
                    .borrow_mut()
                    .push((session, event_id, outcome));
                EffectResult::Recorded
            },
        ))));
    });

    // Part 1: PlanReview intent with Markdown detail, exact `approve` label, and `View plan call`.
    let plan_review = sample_user_question_projection(
        "evt-plan",
        vec![UserQuestionItem {
            id: "q-plan".to_owned(),
            question: "Review the rollout plan".to_owned(),
            header: None,
            detail: Some(
                "## Plan\n\n<script>alert(1)</script>\n\n![blocked](https://evil.example/img.png)\n\n[Spec](https://docs.example.com/plan)"
                    .to_owned(),
            ),
            options: vec![
                UserQuestionOption {
                    label: "Revise plan".to_owned(),
                    description: Some("Request edits".to_owned()),
                },
                UserQuestionOption {
                    label: "Approve plan".to_owned(),
                    description: Some("Proceed with changes".to_owned()),
                },
            ],
            multi_select: false,
            intent: Some(UserQuestionIntent::PlanReview {
                approve: "Approve plan".to_owned(),
                call_id: Some("call-1".to_owned()),
            }),
        }],
        None,
        UserQuestionLifecycle::Pending,
    );

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&session("one"), Some(plan_review), window, cx);
        });
    });
    settle(&mut cx);

    // Even when execution becomes idle (`Succeeded`), a pending user question must keep
    // Composer primary action on `Queue` and block local queue auto-dispatch.
    replace(
        &mut cx,
        &view,
        ended_queued_preview(ExecutionState::Succeeded),
    );
    assert!(
        intents.borrow().is_empty(),
        "pending user question must pause local queue auto-dispatch"
    );
    cx.update(|window, _| {
        assert_eq!(window.find("composer-submit").label(), Some("Queue"));
        assert_eq!(
            label_text_in(window, "question-dock-heading").as_deref(),
            Some("Plan review")
        );
        assert!(window.try_find("question-detail").is_some());
        assert!(window.try_find("question-view-plan-call").is_some());
        assert_eq!(window.find("question-submit").label(), Some("Approve plan"));
    });

    // Scroll inside the bounded question body so the options below the Markdown plan are visible.
    let body_scroll = view
        .read_with(&cx, |view, cx| {
            view.composer
                .as_ref()
                .expect("Composer")
                .read(cx)
                .question_body_scroll()
                .cloned()
        })
        .expect("question body scroll");
    let scroll_y = cx.update(|window, _| {
        let body = window.find("question-dock-body").bounds();
        let opt = window.find("question-option-0").bounds();
        -(opt.origin.y - body.origin.y)
    });
    body_scroll.set_offset(gpui_kit::point(px(0.), scroll_y));
    settle(&mut cx);

    cx.update(|window, cx| {
        // Selecting a non-approve option drops the approve label; choosing approve restores it.
        window.click("question-option-0", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            window.find("question-submit").label(),
            Some("Submit answer")
        );
        window.click("question-option-1", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(window.find("question-submit").label(), Some("Approve plan"));
        window.click("question-view-plan-call", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| window.click("question-submit", cx));
    settle(&mut cx);
    assert_eq!(recorded.borrow().len(), 1);
    assert_eq!(
        recorded.borrow()[0].2,
        UserQuestionOutcome::Answered {
            answers: vec![UserQuestionAnswer {
                id: "q-plan".to_owned(),
                selected: vec!["Approve plan".to_owned()],
                custom: None,
            }],
        }
    );

    // Part 2: Approval intent (no "Other", plain subject text, fixed buttons) + coexistence with ApprovalDock.
    let approval_intent = sample_user_question_projection(
        "evt-perm",
        vec![UserQuestionItem {
            id: "q-perm".to_owned(),
            question: "Fallback question".to_owned(),
            header: None,
            detail: Some("Fallback detail".to_owned()),
            options: Vec::new(),
            multi_select: false,
            intent: Some(UserQuestionIntent::Approval {
                approve: "allow".to_owned(),
                reject: "deny".to_owned(),
                always: Some("always_allow".to_owned()),
                subject_name: Some("git push".to_owned()),
                display_question: Some("Allow pushing branch to origin?".to_owned()),
                display_detail: Some("Remote: origin/main".to_owned()),
                display_approve: Some("Approve push".to_owned()),
            }),
        }],
        None,
        UserQuestionLifecycle::Pending,
    );

    replace(&mut cx, &view, queued_preview());
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&session("one"), Some(approval_intent), window, cx);
        });
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        // Coexistence order: ApprovalDock sits strictly above QuestionDock.
        let approval_bounds = window.find("approval-dock-call-1").bounds();
        let question_bounds = window.find("question-dock").bounds();
        assert!(
            approval_bounds.bottom() <= question_bounds.top() + px(1.),
            "ApprovalDock must stack above QuestionDock: {approval_bounds:?} vs {question_bounds:?}"
        );

        assert_eq!(
            label_text_in(window, "question-dock-heading").as_deref(),
            Some("Permission request")
        );
        assert!(
            window.try_find("question-other-input").is_none(),
            "approval intent must never render Other free-text input"
        );
        assert!(window.try_find("question-option-other").is_none());
        assert_eq!(
            label_text_in(window, "question-approval-subject").as_deref(),
            Some("Subject: git push")
        );
        assert_eq!(
            window.find("question-approval-approve").label(),
            Some("Approve push")
        );
        assert_eq!(
            window.find("question-approval-always").label(),
            Some("always_allow")
        );
        assert_eq!(
            window.find("question-approval-reject").label(),
            Some("deny")
        );
        window.click("question-approval-always", cx);
    });
    settle(&mut cx);
    assert_eq!(recorded.borrow().len(), 2);
    assert_eq!(
        recorded.borrow()[1].2,
        UserQuestionOutcome::Answered {
            answers: vec![UserQuestionAnswer {
                id: "q-perm".to_owned(),
                selected: vec!["always_allow".to_owned()],
                custom: None,
            }],
        }
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn user_question_reconnect_bridge_replacement_carries_offline_to_stale_with_draft(
    cx: &mut TestAppContext,
) {
    use super::host_projection::UserQuestionLifecycle;
    use metis::{
        client::{
            HostEvent, UserQuestionItem, UserQuestionOption, UserQuestionOutcome,
            UserQuestionRequest,
        },
        session_transport::TransportEvent,
    };
    use serde_json::json;
    use tokio::sync::mpsc;

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let key = session("one");
    let snapshot_frame = json!({
        "type": "snapshot",
        "header": {
            "version": 4,
            "id": key.session_id,
            "createdAt": 0,
            "cwd": "/workspace",
            "isSeeded": false,
        },
        "cursor": -1,
        "hasMore": false,
        "records": [],
        "projections": {
            "asOfSeq": -1,
            "values": {
                "title": "Metis session",
                "sessionListMetadata": { "blank": false, "lastPromptAt": null },
            },
        },
        "assistantStream": { "revision": 0 },
    });
    let question_request = UserQuestionRequest {
        client_id: "client-1".to_owned(),
        event_id: "uq-reconnect".to_owned(),
        agent_id: key.session_id.clone(),
        questions: vec![UserQuestionItem {
            id: "q-reconnect".to_owned(),
            question: "Provide rollout note".to_owned(),
            header: Some("Rollout".to_owned()),
            detail: None,
            options: vec![UserQuestionOption {
                label: "Ship now".to_owned(),
                description: None,
            }],
            multi_select: false,
            intent: None,
        }],
        wait: None,
    };

    let (command_sender_1, _command_receiver_1) = mpsc::channel(4);
    let (event_sender_1, event_receiver_1) = mpsc::channel(8);
    let mut bridge_1 = local_host::follow_bridge_from_previous(
        None,
        key.clone(),
        "Metis".to_owned(),
        0,
        command_sender_1,
        event_receiver_1,
    );
    event_sender_1
        .try_send(TransportEvent::Connected {
            client_id: "client-1".to_owned(),
        })
        .unwrap();
    event_sender_1
        .try_send(TransportEvent::FollowFrame(snapshot_frame.clone()))
        .unwrap();
    event_sender_1
        .try_send(TransportEvent::Host(HostEvent::UserQuestion(
            question_request,
        )))
        .unwrap();
    assert!(bridge_1.poll().is_some());
    assert_eq!(
        bridge_1.active_user_question().unwrap().lifecycle,
        UserQuestionLifecycle::Pending
    );

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&key, bridge_1.active_user_question(), window, cx);
        });
    });
    settle(&mut cx);
    set_question_custom_text(&mut cx, &view, "q-reconnect", "preserve across reconnect");

    // Disconnect bridge 1 -> Offline, preserving the user's draft in Composer.
    event_sender_1
        .try_send(TransportEvent::Closed { reason: None })
        .unwrap();
    assert!(bridge_1.poll().is_some());
    assert!(bridge_1.has_terminated());
    assert_eq!(
        bridge_1.active_user_question().unwrap().lifecycle,
        UserQuestionLifecycle::Offline
    );
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&key, bridge_1.active_user_question(), window, cx);
        });
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert_eq!(
            label_text_in(window, "question-dock-status").as_deref(),
            Some("Offline")
        );
    });

    // Replace bridge on reconnect via ActiveHost::follow's bridge builder.
    let (command_sender_2, _command_receiver_2) = mpsc::channel(4);
    let (event_sender_2, event_receiver_2) = mpsc::channel(8);
    let mut bridge_2 = local_host::follow_bridge_from_previous(
        Some(&mut bridge_1),
        key.clone(),
        "Metis".to_owned(),
        1,
        command_sender_2,
        event_receiver_2,
    );
    assert_eq!(
        bridge_2.active_user_question().unwrap().lifecycle,
        UserQuestionLifecycle::Offline
    );

    // Reconnect bridge 2 -> Connected transitions carried Offline question to Stale.
    event_sender_2
        .try_send(TransportEvent::Connected {
            client_id: "client-2".to_owned(),
        })
        .unwrap();
    event_sender_2
        .try_send(TransportEvent::FollowFrame(snapshot_frame))
        .unwrap();
    assert!(bridge_2.poll().is_some());
    assert_eq!(
        bridge_2.active_user_question().unwrap().lifecycle,
        UserQuestionLifecycle::Stale
    );
    assert_eq!(
        bridge_2.answer_user_question("uq-reconnect", UserQuestionOutcome::Delegate),
        EffectResult::Unavailable
    );

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&key, bridge_2.active_user_question(), window, cx);
        });
    });
    settle(&mut cx);

    let preserved = view
        .read_with(&cx, |view, cx| {
            view.composer
                .as_ref()
                .expect("Composer")
                .read(cx)
                .question_custom_input("q-reconnect")
                .map(|input| input.read(cx).value().to_string())
        })
        .expect("custom input preserved across reconnect");
    assert_eq!(preserved, "preserve across reconnect");

    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-status").as_deref(),
            Some("Stale")
        );
        assert_eq!(window.find("question-submit").disabled(), Some(true));
        assert_eq!(window.find("question-cancel").disabled(), Some(true));
        window.click("question-dismiss", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("question-dock").is_none());
    });
    assert!(bridge_2.dismiss_settled_user_question("uq-reconnect"));
    assert!(bridge_2.active_user_question().is_none());
}

#[gpui_kit::test]
fn user_question_multi_select_uncheck_other_suppresses_stale_custom_text(cx: &mut TestAppContext) {
    use metis::client::{
        UserQuestionAnswer, UserQuestionItem, UserQuestionOption, UserQuestionOutcome,
    };

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let recorded: Rc<RefCell<Vec<(SessionKey, String, UserQuestionOutcome)>>> = Rc::default();
    let recorded_hook = Rc::clone(&recorded);
    view.update(&mut cx, |view, _| {
        view.set_user_question_handler_for_test(Some(Rc::new(RefCell::new(
            move |session, event_id, outcome| {
                recorded_hook
                    .borrow_mut()
                    .push((session, event_id, outcome));
                EffectResult::Recorded
            },
        ))));
    });

    let multi = sample_user_question_projection(
        "evt-multi-other",
        vec![UserQuestionItem {
            id: "q-multi".to_owned(),
            question: "Select suites".to_owned(),
            header: Some("Checks".to_owned()),
            detail: None,
            options: vec![
                UserQuestionOption {
                    label: "Unit".to_owned(),
                    description: None,
                },
                UserQuestionOption {
                    label: "Lint".to_owned(),
                    description: None,
                },
            ],
            multi_select: true,
            intent: None,
        }],
        None,
        super::host_projection::UserQuestionLifecycle::Pending,
    );
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&session("one"), Some(multi), window, cx);
        });
    });
    settle(&mut cx);

    // Type custom text with no preset selected -> Other is checked and submit is enabled.
    set_question_custom_text(&mut cx, &view, "q-multi", "stale custom note");
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-option-other").as_deref(),
            Some("[x]")
        );
        assert_ne!(window.find("question-submit").disabled(), Some(true));
        // Uncheck "Other (optional)" while no preset option is selected.
        window.click("question-option-other", cx);
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-option-other").as_deref(),
            Some("[ ]"),
            "Other (optional) must uncheck even when no preset option is selected"
        );
        assert_eq!(
            window.find("question-submit").disabled(),
            Some(true),
            "Submit must disable when Other is unchecked and no preset is selected"
        );
        window.click("question-option-0", cx);
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-option-other").as_deref(),
            Some("[ ]")
        );
        assert_ne!(window.find("question-submit").disabled(), Some(true));
        window.click("question-submit", cx);
    });
    settle(&mut cx);

    assert_eq!(recorded.borrow().len(), 1);
    assert_eq!(
        recorded.borrow()[0].2,
        UserQuestionOutcome::Answered {
            answers: vec![UserQuestionAnswer {
                id: "q-multi".to_owned(),
                selected: vec!["Unit".to_owned()],
                custom: None,
            }],
        }
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn user_question_plan_review_multistep_does_not_auto_approve_or_overwrite_skip(
    cx: &mut TestAppContext,
) {
    use metis::client::{
        UserQuestionAnswer, UserQuestionIntent, UserQuestionItem, UserQuestionOption,
        UserQuestionOutcome,
    };

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let recorded: Rc<RefCell<Vec<(SessionKey, String, UserQuestionOutcome)>>> = Rc::default();
    let recorded_hook = Rc::clone(&recorded);
    view.update(&mut cx, |view, _| {
        view.set_user_question_handler_for_test(Some(Rc::new(RefCell::new(
            move |session, event_id, outcome| {
                recorded_hook
                    .borrow_mut()
                    .push((session, event_id, outcome));
                EffectResult::Recorded
            },
        ))));
    });

    let build_multistep_plan = |event_id: &str| {
        sample_user_question_projection(
            event_id,
            vec![
                UserQuestionItem {
                    id: "q-plan-1".to_owned(),
                    question: "Review step 1 plan".to_owned(),
                    header: Some("Plan".to_owned()),
                    detail: None,
                    options: vec![
                        UserQuestionOption {
                            label: "Revise plan".to_owned(),
                            description: None,
                        },
                        UserQuestionOption {
                            label: "Approve plan".to_owned(),
                            description: None,
                        },
                    ],
                    multi_select: false,
                    intent: Some(UserQuestionIntent::PlanReview {
                        approve: "Approve plan".to_owned(),
                        call_id: None,
                    }),
                },
                UserQuestionItem {
                    id: "q-confirm-2".to_owned(),
                    question: "Proceed with follow-up?".to_owned(),
                    header: Some("Confirm".to_owned()),
                    detail: None,
                    options: vec![
                        UserQuestionOption {
                            label: "Yes".to_owned(),
                            description: None,
                        },
                        UserQuestionOption {
                            label: "No".to_owned(),
                            description: None,
                        },
                    ],
                    multi_select: false,
                    intent: None,
                },
            ],
            None,
            super::host_projection::UserQuestionLifecycle::Pending,
        )
    };

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(
                &session("one"),
                Some(build_multistep_plan("evt-plan-skip")),
                window,
                cx,
            );
        });
    });
    settle(&mut cx);

    // Non-last PlanReview step must not enable Next question to silently auto-approve.
    cx.update(|window, cx| {
        assert_eq!(
            window.find("question-submit").label(),
            Some("Next question")
        );
        assert_eq!(window.find("question-submit").disabled(), Some(true));
        window.click("question-skip", cx);
    });
    settle(&mut cx);

    // Navigate back via Previous: step 1 stays skipped and clicking Next must not approve it.
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-step").as_deref(),
            Some("2 / 2")
        );
        window.click("question-prev", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-step").as_deref(),
            Some("1 / 2")
        );
        assert_eq!(
            label_text_in(window, "question-option-0").as_deref(),
            Some("[ ]")
        );
        assert_eq!(
            label_text_in(window, "question-option-1").as_deref(),
            Some("[ ]")
        );
        assert_eq!(
            window.find("question-submit").label(),
            Some("Next question")
        );
        assert_ne!(window.find("question-submit").disabled(), Some(true));
        window.click("question-submit", cx);
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        assert_eq!(
            label_text_in(window, "question-dock-step").as_deref(),
            Some("2 / 2")
        );
        window.click("question-option-0", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| window.click("question-submit", cx));
    settle(&mut cx);

    assert_eq!(recorded.borrow().len(), 1);
    assert_eq!(
        recorded.borrow()[0].2,
        UserQuestionOutcome::Answered {
            answers: vec![
                UserQuestionAnswer {
                    id: "q-plan-1".to_owned(),
                    selected: Vec::new(),
                    custom: None,
                },
                UserQuestionAnswer {
                    id: "q-confirm-2".to_owned(),
                    selected: vec!["Yes".to_owned()],
                    custom: None,
                },
            ],
        }
    );

    // Explicit choice after Skip + Previous clears skipped state and submits the chosen option.
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(
                &session("one"),
                Some(build_multistep_plan("evt-plan-choose")),
                window,
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, cx| window.click("question-skip", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.click("question-prev", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.click("question-option-0", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.click("question-submit", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.click("question-option-1", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.click("question-submit", cx));
    settle(&mut cx);

    assert_eq!(recorded.borrow().len(), 2);
    assert_eq!(
        recorded.borrow()[1].2,
        UserQuestionOutcome::Answered {
            answers: vec![
                UserQuestionAnswer {
                    id: "q-plan-1".to_owned(),
                    selected: vec!["Revise plan".to_owned()],
                    custom: None,
                },
                UserQuestionAnswer {
                    id: "q-confirm-2".to_owned(),
                    selected: vec!["No".to_owned()],
                    custom: None,
                },
            ],
        }
    );
}

#[gpui_kit::test]
fn user_question_replace_projection_uses_post_snapshot_session_and_restores_focus(
    cx: &mut TestAppContext,
) {
    use crate::workbench::focus::FocusMove;
    use metis::client::{UserQuestionItem, UserQuestionOption};

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let question = sample_user_question_projection(
        "evt-proj-fallback",
        vec![UserQuestionItem {
            id: "q-one".to_owned(),
            question: "Session one question".to_owned(),
            header: Some("One".to_owned()),
            detail: None,
            options: vec![UserQuestionOption {
                label: "Continue".to_owned(),
                description: None,
            }],
            multi_select: false,
            intent: None,
        }],
        None,
        super::host_projection::UserQuestionLifecycle::Pending,
    );

    // Part 1: Removing Session one falls back to Session two without leaking Session one's
    // question into Session two's FocusTopology or Composer.
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_user_question_for_test(&session("one"), Some(question.clone()), window, cx);
        });
    });
    settle(&mut cx);

    let mut only_two = preview();
    only_two.sessions.retain(|s| s.key == session("two"));
    replace(&mut cx, &view, only_two);
    cx.update(|window, _| {
        assert!(window.try_find("question-dock").is_none());
    });
    view.read_with(&cx, |view, _| {
        let controller = view.controller.as_ref().expect("controller");
        assert_eq!(controller.current_session(), Some(&session("two")));
        let mut probe = controller.focus.clone();
        if probe.shell_anchor().region == Region::Navigation {
            probe.reduce(FocusMove::Right);
        }
        assert_ne!(
            probe.shell_anchor().region,
            Region::Question,
            "deleted session's question must not leak into fallback session FocusTopology"
        );
        for _ in 0..4 {
            probe.reduce(FocusMove::Up);
            assert_ne!(
                probe.shell_anchor().region,
                Region::Question,
                "deleted session's question must not leak into fallback session FocusTopology"
            );
        }
    });

    // Part 2: STA-05 native-focus fallback inside Workbench::replace_projection when a
    // focused QuestionDock disappears before deferred focus-in updates logical focus.
    replace(&mut cx, &view, preview());
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.open_session(session("one"), window, cx);
            view.set_user_question_for_test(&session("one"), Some(question), window, cx);
        });
    });
    settle(&mut cx);

    let composer_input = input(&view, &cx);
    let custom_input = view
        .read_with(&cx, |view, cx| {
            view.composer
                .as_ref()
                .expect("Composer")
                .read(cx)
                .question_custom_input("q-one")
        })
        .expect("question custom input");

    cx.update(|window, cx| {
        // Move native focus into QuestionDock without running deferred note_focus yet,
        // then clear the question and refresh through Workbench::replace_projection.
        custom_input.read(cx).focus_handle(cx).focus(window, cx);
        view.update(cx, |view, cx| {
            view.user_questions_override.remove(&session("one"));
            view.replace_projection(preview(), Some(&session("one")), window, cx);
        });
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        assert!(window.try_find("question-dock").is_none());
        assert!(
            composer_input.read(cx).focus_handle(cx).is_focused(window),
            "replace_projection must restore native focus to Composer when focused QuestionDock disappears"
        );
    });
}

fn sample_job_record(
    job_id: &str,
    label: &str,
    status: super::host_projection::JobProjectionStatus,
    progress: Option<&str>,
    detail: Option<&str>,
    tool_call: Option<ToolCallKey>,
    in_live_registry: bool,
) -> super::host_projection::JobRecordProjection {
    super::host_projection::JobRecordProjection {
        job_id: job_id.to_owned(),
        kind: "bash".to_owned(),
        label: label.to_owned(),
        owner: Some("agent-1".to_owned()),
        status,
        progress: progress.map(str::to_owned),
        detail: detail.map(str::to_owned),
        started_at: 1_700_000_000_000,
        finished_at: status.is_terminal().then_some(1_700_000_005_000),
        output: metis::client::JobOutputMeta {
            total: 0,
            earliest: 0,
            spill_paths: Vec::new(),
        },
        output_limit_bytes: Some(128 * 1024),
        cause: None,
        producer_reported: None,
        tool_call,
        exact_call_id: None,
        in_live_registry,
    }
}

fn sample_jobs_projection(
    jobs: Vec<super::host_projection::JobRecordProjection>,
    offline: bool,
    job_list_error: Option<&str>,
) -> super::host_projection::SessionJobsProjection {
    super::host_projection::SessionJobsProjection {
        jobs,
        job_list_synced: job_list_error.is_none(),
        job_list_error: job_list_error.map(str::to_owned),
        offline,
        turn_checkpoints: BTreeMap::new(),
    }
}

fn texts_within(window: &mut gpui_kit::Window, id: &str) -> Vec<String> {
    let bounds = window.find(id.to_owned()).bounds();
    test_support::texts(window)
        .into_iter()
        .filter(|item| {
            let b = item.bounds();
            b.origin.x >= bounds.origin.x - px(1.)
                && b.origin.y >= bounds.origin.y - px(1.)
                && b.right() <= bounds.right() + px(1.)
                && b.bottom() <= bounds.bottom() + px(1.)
        })
        .map(|item| item.text().to_owned())
        .collect()
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn jobs_rail_header_toggle_escape_focus_and_mutual_exclusion_with_diff_rail(
    cx: &mut TestAppContext,
) {
    use super::TestJobCommand;
    use super::host_projection::JobProjectionStatus;

    let (handle, view, _) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let commands: Rc<RefCell<Vec<TestJobCommand>>> = Rc::new(RefCell::new(Vec::new()));
    let recorded = Rc::clone(&commands);
    cx.update(|_, cx| {
        view.update(cx, |view, _| {
            view.set_job_command_handler_for_test(Some(Rc::new(RefCell::new(move |cmd| {
                recorded.borrow_mut().push(cmd);
                EffectResult::Recorded
            }))));
        });
    });

    // Focus Composer with a draft & selection before jobs arrive — STA-06: must not steal focus.
    set_draft(&mut cx, &view, "draft survives jobs", 2..7);
    let input_focus = input(&view, &cx).read_with(&cx, gpui_kit::Focusable::focus_handle);
    cx.update(|window, cx| {
        input_focus.focus(window, cx);
        assert_eq!(window.find("jobs-rail-entry").label(), Some("Jobs"));
    });

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_jobs_for_test(
                &session("one"),
                sample_jobs_projection(
                    vec![
                        sample_job_record(
                            "j-run",
                            "cargo test",
                            JobProjectionStatus::Running,
                            Some("step 1/2"),
                            None,
                            None,
                            true,
                        ),
                        sample_job_record(
                            "j-stop",
                            "vite dev",
                            JobProjectionStatus::Stopping,
                            None,
                            None,
                            None,
                            true,
                        ),
                        sample_job_record(
                            "j-done",
                            "echo ok",
                            JobProjectionStatus::Completed,
                            None,
                            Some("exit code: 0"),
                            None,
                            false,
                        ),
                    ],
                    false,
                    None,
                ),
                cx,
            );
        });
    });
    settle(&mut cx);

    cx.update(|window, _| {
        assert_eq!(window.find("jobs-rail-entry").label(), Some("Jobs (2)"));
        assert!(
            input_focus.is_focused(window),
            "background job updates must not steal Composer focus"
        );
    });
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.selected_range()),
        2..7
    );

    // Clicking Jobs entry opens Jobs Rail; clicking again toggles it closed and restores focus.
    cx.update(|window, cx| window.click("jobs-rail-entry", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.jobs_rail.is_some()));
    cx.update(|window, _| {
        assert!(window.find("session-jobs-rail").visible());
        assert!(window.try_find("session-review-rail").is_none());
    });

    // Expand a job, then push live output chunks while Composer is focused — STA-06:
    // live chunk updates must not steal Composer focus/draft/selection or disturb timeline scroll.
    cx.update(|window, cx| window.click("job-inspect-j-run", cx));
    settle(&mut cx);
    assert_eq!(
        commands.borrow().as_slice(),
        &[TestJobCommand::Follow {
            session: session("one"),
            job_id: "j-run".to_owned(),
        }]
    );
    let timeline_scroller = scroller(&view, &cx);
    timeline_scroller.update(&mut cx, |state, cx| state.scroll_to_item(0, cx));
    settle(&mut cx);
    let scroll_before_chunks =
        timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top());
    cx.update(|window, cx| input_focus.focus(window, cx));
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_job_output_for_test(
                &session("one"),
                "j-run",
                Some(super::host_projection::JobOutputProjection {
                    job_id: "j-run".to_owned(),
                    chunks: vec![
                        metis::client::JobChunk {
                            at: 1,
                            text: "live chunk 1\n".to_owned(),
                            channel: Some(metis::client::JobChunkChannel::Stdout),
                            gap_before: false,
                        },
                        metis::client::JobChunk {
                            at: 2,
                            text: "live chunk 2\n".to_owned(),
                            channel: Some(metis::client::JobChunkChannel::Stdout),
                            gap_before: false,
                        },
                    ],
                    buffered_bytes: 26,
                    truncated_bytes: 0,
                    next_offset: 26,
                    earliest_offset: 0,
                    total_bytes: 26,
                    lossy: false,
                    gap_detected: false,
                    spill_paths: Vec::new(),
                    following: true,
                    error: None,
                }),
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            input_focus.is_focused(window),
            "live job output chunks must not steal Composer focus (STA-06)"
        );
    });
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "draft survives jobs"
    );
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.selected_range()),
        2..7
    );
    assert_eq!(
        timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top()),
        scroll_before_chunks,
        "live job output chunks must not disturb timeline scroll position (STA-06)"
    );

    // Open Review Diff -> closes Jobs Rail AND immediately unfollows the job.

    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.jobs_rail.is_none()));
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_some()));
    assert_eq!(
        commands.borrow().last(),
        Some(&TestJobCommand::Unfollow {
            session: session("one"),
            job_id: "j-run".to_owned(),
        }),
        "opening ReviewRail must immediately unfollow any expanded job"
    );
    cx.update(|window, _| {
        assert!(window.try_find("session-jobs-rail").is_none());
        assert!(window.find("session-review-rail").visible());
    });

    // Opening Jobs Rail closes ReviewRail (single open companion rail at a time).
    cx.update(|window, cx| window.click("jobs-rail-entry", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_none()));
    assert!(view.read_with(&cx, |view, _| view.jobs_rail.is_some()));

    // Toggle off via header button restores jobs_entry_focus.
    cx.update(|window, cx| window.click("jobs-rail-entry", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.jobs_rail.is_none()));
    cx.update(|window, _| {
        assert_eq!(window.find("jobs-rail-entry").focused(), Some(true));
    });

    // Reopen Jobs Rail, then open Models Settings overlay -> Escape closes ONLY the overlay.
    let mock_backend = models_settings_test_support::MockModelsBackend::new(
        models_settings_test_support::sample_models_snapshot(true),
    );
    cx.update(|_, cx| {
        view.update(cx, |view, _| {
            view.set_models_settings_backend_for_test(Some(Rc::new(mock_backend.clone())));
        });
    });
    cx.update(|window, cx| window.click("jobs-rail-entry", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.click("models-settings-entry", cx));
    models_settings_test_support::settle_sheet(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.models_settings_panel().is_some()));
    assert!(view.read_with(&cx, |view, _| view.jobs_rail.is_some()));

    cx.update(|window, cx| window.press("escape", cx));
    models_settings_test_support::settle_sheet(&mut cx);
    assert!(
        view.read_with(&cx, |view, _| view.models_settings_panel().is_none()),
        "Escape must close Models Settings overlay"
    );
    assert!(
        view.read_with(&cx, |view, _| view.jobs_rail.is_some()),
        "Escape on Models Settings overlay must leave Jobs Rail open underneath"
    );

    // Next Escape (with focus outside Composer) closes Jobs Rail and restores jobs_entry_focus.
    let jobs_focus = view.read_with(&cx, |view, _| view.jobs_entry_focus.clone());
    cx.update(|window, cx| jobs_focus.focus(window, cx));
    cx.update(|window, cx| window.press("escape", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.jobs_rail.is_none()));
    cx.update(|window, _| {
        assert_eq!(window.find("jobs-rail-entry").focused(), Some(true));
    });

    // Escape while Composer owns focus closes Jobs Rail without stealing Composer focus.
    cx.update(|window, cx| window.click("jobs-rail-entry", cx));
    settle(&mut cx);
    cx.update(|window, cx| input_focus.focus(window, cx));
    cx.update(|window, cx| window.press("escape", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.jobs_rail.is_none()));
    cx.update(|window, _| {
        assert!(
            input_focus.is_focused(window),
            "Escape while Composer owns focus must keep Composer focused"
        );
    });
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "draft survives jobs"
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn jobs_rail_on_demand_follow_unfollow_and_session_switch_cleanup(cx: &mut TestAppContext) {
    use super::TestJobCommand;
    use super::host_projection::JobProjectionStatus;

    let (handle, view, _) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let commands: Rc<RefCell<Vec<TestJobCommand>>> = Rc::new(RefCell::new(Vec::new()));
    let recorded = Rc::clone(&commands);
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_job_command_handler_for_test(Some(Rc::new(RefCell::new(move |cmd| {
                recorded.borrow_mut().push(cmd);
                EffectResult::Recorded
            }))));
            view.set_jobs_for_test(
                &session("one"),
                sample_jobs_projection(
                    vec![
                        sample_job_record(
                            "j1",
                            "build crate",
                            JobProjectionStatus::Running,
                            Some("compiling"),
                            None,
                            None,
                            true,
                        ),
                        sample_job_record(
                            "j2",
                            "run lints",
                            JobProjectionStatus::Running,
                            None,
                            None,
                            None,
                            true,
                        ),
                    ],
                    false,
                    None,
                ),
                cx,
            );
            view.set_jobs_for_test(
                &session("two"),
                sample_jobs_projection(
                    vec![sample_job_record(
                        "j-two-1",
                        "session two watcher",
                        JobProjectionStatus::Running,
                        None,
                        None,
                        None,
                        true,
                    )],
                    false,
                    None,
                ),
                cx,
            );
        });
    });
    settle(&mut cx);

    // Opening Jobs Rail must NOT auto-follow any job (strictly on-demand).
    cx.update(|window, cx| window.click("jobs-rail-entry", cx));
    settle(&mut cx);
    assert!(
        commands.borrow().is_empty(),
        "opening Jobs Rail must not start background job/follow streams"
    );

    // Expanding j1 follows j1.
    cx.update(|window, cx| window.click("job-inspect-j1", cx));
    settle(&mut cx);
    assert_eq!(
        commands.borrow().as_slice(),
        &[TestJobCommand::Follow {
            session: session("one"),
            job_id: "j1".to_owned(),
        }]
    );
    cx.update(|window, _| {
        assert!(window.try_find("job-output-j1").is_some());
        assert!(window.try_find("job-output-j2").is_none());
    });

    // Expanding j2 immediately unfollows j1 BEFORE following j2 (single stream per session).
    cx.update(|window, cx| window.click("job-inspect-j2", cx));
    settle(&mut cx);
    assert_eq!(
        commands.borrow().as_slice(),
        &[
            TestJobCommand::Follow {
                session: session("one"),
                job_id: "j1".to_owned(),
            },
            TestJobCommand::Unfollow {
                session: session("one"),
                job_id: "j1".to_owned(),
            },
            TestJobCommand::Follow {
                session: session("one"),
                job_id: "j2".to_owned(),
            },
        ]
    );

    // Collapsing j2 immediately unfollows j2.
    cx.update(|window, cx| window.click("job-inspect-j2", cx));
    settle(&mut cx);
    assert_eq!(
        commands.borrow().last(),
        Some(&TestJobCommand::Unfollow {
            session: session("one"),
            job_id: "j2".to_owned(),
        })
    );
    cx.update(|window, _| {
        assert!(window.try_find("job-output-j2").is_none());
    });

    // Re-expand j2, then switch to session("two") -> unfollows j2, keeps rail open on session("two") with expanded reset.
    cx.update(|window, cx| window.click("job-inspect-j2", cx));
    settle(&mut cx);
    commands.borrow_mut().clear();

    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
    });
    settle(&mut cx);

    assert_eq!(
        commands.borrow().as_slice(),
        &[TestJobCommand::Unfollow {
            session: session("one"),
            job_id: "j2".to_owned(),
        }],
        "switching sessions must immediately unfollow the previous session's expanded job"
    );
    assert!(view.read_with(&cx, |view, _| {
        view.jobs_rail
            .as_ref()
            .is_some_and(|rail| rail.session == session("two") && rail.expanded_job.is_none())
    }));
    cx.update(|window, _| {
        assert!(window.find("session-jobs-rail").visible());
        assert!(window.try_find("job-row-j-two-1").is_some());
        assert!(window.try_find("job-row-j2").is_none());
        assert_eq!(window.find("jobs-rail-entry").label(), Some("Jobs (1)"));
    });

    // Expanding j-two-1 and clicking Close immediately unfollows j-two-1.
    commands.borrow_mut().clear();
    cx.update(|window, cx| window.click("job-inspect-j-two-1", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.click("jobs-rail-close", cx));
    settle(&mut cx);
    assert_eq!(
        commands.borrow().as_slice(),
        &[
            TestJobCommand::Follow {
                session: session("two"),
                job_id: "j-two-1".to_owned(),
            },
            TestJobCommand::Unfollow {
                session: session("two"),
                job_id: "j-two-1".to_owned(),
            },
        ]
    );
    assert!(view.read_with(&cx, |view, _| view.jobs_rail.is_none()));
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn jobs_rail_honest_statuses_stop_transition_output_notices_and_offline(cx: &mut TestAppContext) {
    use super::TestJobCommand;
    use super::host_projection::{JobOutputProjection, JobProjectionStatus};
    use metis::client::{JobChunk, JobChunkChannel};

    let (handle, view, _) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let commands: Rc<RefCell<Vec<TestJobCommand>>> = Rc::new(RefCell::new(Vec::new()));
    let recorded = Rc::clone(&commands);

    let all_seven = sample_jobs_projection(
        vec![
            sample_job_record(
                "j-run",
                "running job",
                JobProjectionStatus::Running,
                Some("step 2/5"),
                None,
                None,
                true,
            ),
            sample_job_record(
                "j-stopping",
                "stopping job",
                JobProjectionStatus::Stopping,
                None,
                None,
                None,
                true,
            ),
            sample_job_record(
                "j-offline",
                "offline job",
                JobProjectionStatus::Offline,
                None,
                None,
                None,
                true,
            ),
            sample_job_record(
                "j-unknown",
                "post-restart job",
                JobProjectionStatus::Unknown,
                None,
                None,
                None,
                false,
            ),
            sample_job_record(
                "j-failed",
                "failed job",
                JobProjectionStatus::Failed,
                None,
                Some("panic at line 12"),
                None,
                false,
            ),
            sample_job_record(
                "j-killed",
                "killed job",
                JobProjectionStatus::Killed,
                None,
                Some("user stop"),
                None,
                false,
            ),
            sample_job_record(
                "j-completed",
                "completed non-zero job",
                JobProjectionStatus::Completed,
                None,
                Some("exit code: 2"),
                None,
                false,
            ),
        ],
        false,
        Some("job/list timed out"),
    );

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_job_command_handler_for_test(Some(Rc::new(RefCell::new(move |cmd| {
                recorded.borrow_mut().push(cmd);
                EffectResult::Recorded
            }))));
            view.set_jobs_for_test(&session("one"), all_seven.clone(), cx);
            view.set_job_output_for_test(
                &session("one"),
                "j-completed",
                Some(JobOutputProjection {
                    job_id: "j-completed".to_owned(),
                    chunks: vec![
                        JobChunk {
                            at: 1,
                            text: "normal line\n".to_owned(),
                            channel: Some(JobChunkChannel::Stdout),
                            gap_before: false,
                        },
                        JobChunk {
                            at: 2,
                            text: "error line\n".to_owned(),
                            channel: Some(JobChunkChannel::Stderr),
                            gap_before: true,
                        },
                        JobChunk {
                            at: 3,
                            text: "phase info\n".to_owned(),
                            channel: Some(JobChunkChannel::Log),
                            gap_before: false,
                        },
                    ],
                    buffered_bytes: 34,
                    truncated_bytes: 4096,
                    next_offset: 4130,
                    earliest_offset: 4096,
                    total_bytes: 4130,
                    lossy: true,
                    gap_detected: true,
                    spill_paths: vec!["/tmp/metis-job-spill.log".to_owned()],
                    following: false,
                    error: Some("stream stalled".to_owned()),
                }),
                cx,
            );
        });
    });
    settle(&mut cx);

    cx.update(|window, cx| window.click("jobs-rail-entry", cx));
    settle(&mut cx);

    // Verify all 7 honest status labels, exit code: 2 detail, job_list_error banner, and Stop availability.
    cx.update(|window, _| {
        assert!(window.try_find("jobs-rail-error-banner").is_some());
        for (id, expected) in [
            ("job-status-j-run", "Running"),
            ("job-status-j-stopping", "Stopping"),
            ("job-status-j-offline", "Offline"),
            ("job-status-j-unknown", "Unknown"),
            ("job-status-j-failed", "Failed"),
            ("job-status-j-killed", "Killed"),
            ("job-status-j-completed", "Completed"),
        ] {
            let texts = texts_within(window, id);
            assert!(
                texts.iter().any(|t| t == expected),
                "expected {expected} inside {id}, got {texts:?}"
            );
        }
        assert!(
            texts_within(window, "job-detail-j-completed")
                .iter()
                .any(|t| t.contains("exit code: 2")),
            "Completed non-zero detail must never be hidden"
        );
        assert_ne!(window.find("job-stop-j-run").disabled(), Some(true));
        assert_eq!(window.find("job-stop-j-stopping").disabled(), Some(true));
        assert_eq!(window.find("job-stop-j-offline").disabled(), Some(true));
        assert_eq!(window.find("job-stop-j-unknown").disabled(), Some(true));
        assert!(window.try_find("job-stop-j-completed").is_none());
        assert!(window.try_find("job-stop-j-killed").is_none());
        assert!(window.try_find("job-stop-j-failed").is_none());
    });

    // Clicking Stop on Running job dispatches Kill and transitions honestly to Stopping.
    cx.update(|window, cx| window.click("job-stop-j-run", cx));
    settle(&mut cx);
    assert_eq!(
        commands.borrow().as_slice(),
        &[TestJobCommand::Kill {
            session: session("one"),
            job_id: "j-run".to_owned(),
        }]
    );
    cx.update(|window, _| {
        assert!(
            texts_within(window, "job-status-j-run")
                .iter()
                .any(|t| t == "Stopping")
        );
        assert_eq!(window.find("job-stop-j-run").disabled(), Some(true));
    });

    // Scroll to the bottom of the single jobs-rail-body scroll container to inspect j-completed.
    let body_scroll = view
        .read_with(&cx, |view, _| view.jobs_body_scroll())
        .expect("jobs body scroll handle");
    cx.update(|_, _| {
        let max_y = body_scroll.max_offset().y;
        body_scroll.set_offset(gpui_kit::Point {
            x: px(0.),
            y: -max_y,
        });
    });
    settle(&mut cx);

    // Expand j-completed and verify stdout/stderr/log channels + truncation/lossy/gap/spill/error notices.
    cx.update(|window, cx| window.click("job-inspect-j-completed", cx));
    settle(&mut cx);
    cx.update(|_, _| {
        let max_y = body_scroll.max_offset().y;
        body_scroll.set_offset(gpui_kit::Point {
            x: px(0.),
            y: -max_y,
        });
    });
    settle(&mut cx);
    cx.update(|window, _| {
        let output_texts = texts_within(window, "job-output-j-completed").join("\n");
        assert!(
            output_texts.contains("[stdout] normal line"),
            "stdout chunk missing: {output_texts}"
        );
        assert!(
            output_texts.contains("[gap] [stderr] error line"),
            "stderr + gap chunk missing: {output_texts}"
        );
        assert!(
            output_texts.contains("[log] phase info"),
            "log chunk missing: {output_texts}"
        );
        assert!(
            output_texts.contains("4096 bytes dropped"),
            "truncation notice missing: {output_texts}"
        );
        assert!(
            output_texts.contains("lossy"),
            "lossy notice missing: {output_texts}"
        );
        assert!(
            output_texts.contains("gap detected"),
            "gap_detected notice missing: {output_texts}"
        );
        assert!(
            output_texts.contains("/tmp/metis-job-spill.log"),
            "spill_paths notice missing: {output_texts}"
        );
        assert!(
            output_texts.contains("stream stalled"),
            "stream error notice missing: {output_texts}"
        );
    });

    // Going offline displays the offline banner and disables Stop even on a Running job.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_jobs_for_test(
                &session("one"),
                sample_jobs_projection(
                    vec![sample_job_record(
                        "j-still-running",
                        "background build",
                        JobProjectionStatus::Running,
                        None,
                        None,
                        None,
                        true,
                    )],
                    true,
                    None,
                ),
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("jobs-rail-offline-banner").is_some());
        assert_eq!(
            window.find("job-stop-j-still-running").disabled(),
            Some(true),
            "Stop must be disabled while session jobs projection is offline"
        );
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn jobs_rail_tool_call_shared_identity_inspect_stop_and_reveal(cx: &mut TestAppContext) {
    use super::TestJobCommand;
    use super::host_projection::JobProjectionStatus;

    let (handle, view, _) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let commands: Rc<RefCell<Vec<TestJobCommand>>> = Rc::new(RefCell::new(Vec::new()));
    let recorded = Rc::clone(&commands);
    let linked_key = ToolCallKey {
        session: session("one"),
        call_id: "call-1".to_owned(),
    };

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_job_command_handler_for_test(Some(Rc::new(RefCell::new(move |cmd| {
                recorded.borrow_mut().push(cmd);
                EffectResult::Recorded
            }))));
            view.set_jobs_for_test(
                &session("one"),
                sample_jobs_projection(
                    vec![
                        sample_job_record(
                            "j-linked",
                            "cargo nextest",
                            JobProjectionStatus::Running,
                            Some("12/40"),
                            None,
                            Some(linked_key.clone()),
                            true,
                        ),
                        sample_job_record(
                            "j-unowned",
                            "daemon watcher",
                            JobProjectionStatus::Running,
                            None,
                            None,
                            None,
                            true,
                        ),
                    ],
                    false,
                    None,
                ),
                cx,
            );
        });
    });
    settle(&mut cx);

    // Single shared ToolCall card (zero duplicate cards), with inline live status, Inspect output, and Stop.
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
        "linked background job must share the existing ToolCall card without creating duplicates"
    );
    cx.update(|window, _| {
        assert!(window.find("tool-call-call-1").visible());
        assert!(window.try_find("tool-call-j-linked").is_none());
        let status_texts = texts_within(window, "tool-call-job-status-call-1").join(" ");
        assert!(
            status_texts.contains("Running") && status_texts.contains("12/40"),
            "ToolCall inline status chip must show live job status + progress: {status_texts}"
        );
        assert!(window.try_find("tool-call-inspect-job-call-1").is_some());
        assert_ne!(
            window.find("tool-call-stop-job-call-1").disabled(),
            Some(true)
        );
    });

    // Clicking Inspect output on ToolCall opens Jobs Rail, expands j-linked, and follows it.
    cx.update(|window, cx| window.click("tool-call-inspect-job-call-1", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| {
        view.jobs_rail
            .as_ref()
            .is_some_and(|rail| rail.expanded_job.as_deref() == Some("j-linked"))
    }));
    assert_eq!(
        commands.borrow().as_slice(),
        &[TestJobCommand::Follow {
            session: session("one"),
            job_id: "j-linked".to_owned(),
        }]
    );

    // Jobs Rail shows View tool call ONLY for the linked job, omitting it for unowned jobs.
    cx.update(|window, _| {
        assert!(window.try_find("job-reveal-tool-j-linked").is_some());
        assert!(
            window.try_find("job-reveal-tool-j-unowned").is_none(),
            "unowned jobs must omit View tool call"
        );
        assert!(window.try_find("tool-body-call-1").is_none());
    });

    // Clicking View tool call reveals & expands the originating ToolCall card and focuses its summary.
    cx.update(|window, cx| window.click("job-reveal-tool-j-linked", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("tool-body-call-1").is_some(),
            "View tool call must expand the originating ToolCall card"
        );
        assert_eq!(window.find("tool-call-1-summary").focused(), Some(true));
    });

    // Closing Jobs Rail restores focus to the originating ToolCall trigger recorded by Inspect output.
    let jobs_focus = view.read_with(&cx, |view, _| view.jobs_entry_focus.clone());
    cx.update(|window, cx| jobs_focus.focus(window, cx));
    cx.update(|window, cx| window.click("jobs-rail-close", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("session-jobs-rail").is_none());
        assert_eq!(
            window.find("tool-call-1-summary").focused(),
            Some(true),
            "closing Jobs Rail opened from a ToolCall must restore focus to that ToolCall"
        );
    });

    // Clicking Stop on the ToolCall card calls kill_job and transitions inline status to Stopping.
    cx.update(|window, cx| window.click("tool-call-stop-job-call-1", cx));
    settle(&mut cx);
    assert_eq!(
        commands.borrow().last(),
        Some(&TestJobCommand::Kill {
            session: session("one"),
            job_id: "j-linked".to_owned(),
        })
    );
    cx.update(|window, _| {
        let status_texts = texts_within(window, "tool-call-job-status-call-1").join(" ");
        assert!(
            status_texts.contains("Stopping"),
            "ToolCall inline status must immediately reflect Stopping: {status_texts}"
        );
        assert_eq!(
            window.find("tool-call-stop-job-call-1").disabled(),
            Some(true)
        );
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn jobs_rail_split_tick_connected_then_snapshot_resumes_expanded_job_follow(
    cx: &mut TestAppContext,
) {
    use super::TestJobCommand;
    use super::host_projection::{JobOutputProjection, JobProjectionStatus};
    use metis::session_transport::TransportEvent;
    use serde_json::json;
    use tokio::sync::mpsc;

    let mut offline_preview = preview();
    offline_preview.sessions[0].connection = ConnectionState::Offline;
    let (handle, view, _) = open_preview_at(cx, offline_preview, 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let key = session("one");
    let commands: Rc<RefCell<Vec<TestJobCommand>>> = Rc::new(RefCell::new(Vec::new()));
    let recorded = Rc::clone(&commands);

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_job_command_handler_for_test(Some(Rc::new(RefCell::new(move |cmd| {
                recorded.borrow_mut().push(cmd);
                EffectResult::Recorded
            }))));
            view.set_jobs_for_test(
                &key,
                sample_jobs_projection(
                    vec![sample_job_record(
                        "j-live",
                        "watch tests",
                        JobProjectionStatus::Running,
                        None,
                        None,
                        None,
                        true,
                    )],
                    true,
                    None,
                ),
                cx,
            );
            view.set_job_output_for_test(
                &key,
                "j-live",
                Some(JobOutputProjection {
                    job_id: "j-live".to_owned(),
                    chunks: Vec::new(),
                    buffered_bytes: 0,
                    truncated_bytes: 0,
                    next_offset: 0,
                    earliest_offset: 0,
                    total_bytes: 0,
                    lossy: false,
                    gap_detected: false,
                    spill_paths: Vec::new(),
                    following: false,
                    error: None,
                }),
                cx,
            );
        });
    });
    settle(&mut cx);

    // Open Jobs Rail and expand j-live, then simulate transport disconnect clearing the
    // active follow stream (`following: false`) before reconnect begins.
    cx.update(|window, cx| window.click("jobs-rail-entry", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.click("job-inspect-j-live", cx));
    settle(&mut cx);
    commands.borrow_mut().clear();
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_job_output_for_test(
                &key,
                "j-live",
                Some(JobOutputProjection {
                    job_id: "j-live".to_owned(),
                    chunks: Vec::new(),
                    buffered_bytes: 0,
                    truncated_bytes: 0,
                    next_offset: 0,
                    earliest_offset: 0,
                    total_bytes: 0,
                    lossy: false,
                    gap_detected: false,
                    spill_paths: Vec::new(),
                    following: false,
                    error: None,
                }),
                cx,
            );
        });
    });
    settle(&mut cx);

    let (command_sender, _command_receiver) = mpsc::channel(4);
    let (event_sender, event_receiver) = mpsc::channel(8);
    let mut bridge = local_host::follow_bridge_from_previous(
        None,
        key.clone(),
        "Metis".to_owned(),
        1,
        command_sender,
        event_receiver,
    );
    let mut active_connection = ConnectionState::Offline;

    // Tick 1: Transport Connected arrives before Snapshot -> socket is Online,
    // published Session stays Offline, and no Follow is emitted yet.
    event_sender
        .try_send(TransportEvent::Connected {
            client_id: "split-tick-client".to_owned(),
        })
        .expect("queue Connected");
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.drain_bridge_for_test(&key, &mut active_connection, &mut bridge, window, cx);
        });
    });
    settle(&mut cx);

    assert_eq!(active_connection, ConnectionState::Online);
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.projection
                .session(&key)
                .map(|session| session.connection)
        }),
        Some(ConnectionState::Offline),
        "published Session must remain Offline until Snapshot arrives"
    );
    assert!(
        commands.borrow().is_empty(),
        "Tick 1 Connected without Snapshot must not emit job/follow yet"
    );

    // Tick 2: FollowFrame(Snapshot) arrives -> published Session flips Offline -> Online
    // and auto-resumes job/follow for the expanded job despite active_connection already being Online.
    let snapshot_frame = json!({
        "type": "snapshot",
        "header": {
            "version": 4,
            "id": key.session_id,
            "createdAt": 0,
            "cwd": "/workspace",
            "isSeeded": false,
        },
        "cursor": -1,
        "hasMore": false,
        "records": [],
        "projections": {
            "asOfSeq": -1,
            "values": {
                "title": "Metis session",
                "sessionListMetadata": { "blank": false, "lastPromptAt": null },
            },
        },
        "assistantStream": { "revision": 0 },
    });
    event_sender
        .try_send(TransportEvent::FollowFrame(snapshot_frame.clone()))
        .expect("queue Snapshot");
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.drain_bridge_for_test(&key, &mut active_connection, &mut bridge, window, cx);
        });
    });
    settle(&mut cx);

    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.projection
                .session(&key)
                .map(|session| session.connection)
        }),
        Some(ConnectionState::Online)
    );
    assert_eq!(
        commands.borrow().as_slice(),
        &[TestJobCommand::Follow {
            session: key.clone(),
            job_id: "j-live".to_owned(),
        }],
        "Tick 2 Snapshot after split-tick Connected must auto-resume job/follow"
    );

    // Tick 3: Subsequent drain while already published Online must NOT re-emit job/follow,
    // even if `following` is false, because `was_online` is now true.
    commands.borrow_mut().clear();
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_job_output_for_test(
                &key,
                "j-live",
                Some(JobOutputProjection {
                    job_id: "j-live".to_owned(),
                    chunks: Vec::new(),
                    buffered_bytes: 0,
                    truncated_bytes: 0,
                    next_offset: 0,
                    earliest_offset: 0,
                    total_bytes: 0,
                    lossy: false,
                    gap_detected: false,
                    spill_paths: Vec::new(),
                    following: false,
                    error: None,
                }),
                cx,
            );
        });
    });
    event_sender
        .try_send(TransportEvent::FollowFrame(snapshot_frame))
        .expect("queue second frame");
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.drain_bridge_for_test(&key, &mut active_connection, &mut bridge, window, cx);
        });
    });
    settle(&mut cx);
    assert!(
        commands.borrow().is_empty(),
        "already-online drain must not emit duplicate job/follow"
    );

    // Guard check: resume_expanded_job_follow_if_needed must NOT emit job/follow when
    // job_list_synced is true and the expanded job is absent from projection.jobs.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.jobs_override
                .insert(key.clone(), sample_jobs_projection(Vec::new(), false, None));
            view.resume_expanded_job_follow_if_needed(&key, cx);
        });
    });
    settle(&mut cx);
    assert!(
        commands.borrow().is_empty(),
        "resume_expanded_job_follow_if_needed must skip jobs absent from a synced job list"
    );
}

#[gpui_kit::test]
fn jobs_rail_vanishing_expanded_job_cleans_up_and_unfollows(cx: &mut TestAppContext) {
    use super::TestJobCommand;
    use super::host_projection::JobProjectionStatus;

    let (handle, view, _) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let key = session("one");
    let commands: Rc<RefCell<Vec<TestJobCommand>>> = Rc::new(RefCell::new(Vec::new()));
    let recorded = Rc::clone(&commands);

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_job_command_handler_for_test(Some(Rc::new(RefCell::new(move |cmd| {
                recorded.borrow_mut().push(cmd);
                EffectResult::Recorded
            }))));
            view.set_jobs_for_test(
                &key,
                sample_jobs_projection(
                    vec![sample_job_record(
                        "j-vanish",
                        "short task",
                        JobProjectionStatus::Running,
                        None,
                        None,
                        None,
                        true,
                    )],
                    false,
                    None,
                ),
                cx,
            );
        });
    });
    settle(&mut cx);

    cx.update(|window, cx| window.click("jobs-rail-entry", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.click("job-inspect-j-vanish", cx));
    settle(&mut cx);
    commands.borrow_mut().clear();

    // Unsynced or offline projections must NOT clear expanded_job prematurely.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_jobs_for_test(
                &key,
                sample_jobs_projection(Vec::new(), false, Some("transient list failure")),
                cx,
            );
            view.set_jobs_for_test(&key, sample_jobs_projection(Vec::new(), true, None), cx);
        });
    });
    settle(&mut cx);
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.jobs_rail
                .as_ref()
                .and_then(|rail| rail.expanded_job.clone())
        }),
        Some("j-vanish".to_owned())
    );
    assert!(commands.borrow().is_empty());

    // Once an online, synced projection omits j-vanish, expanded_job clears and unfollows it.
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_jobs_for_test(&key, sample_jobs_projection(Vec::new(), false, None), cx);
        });
    });
    settle(&mut cx);
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.jobs_rail
                .as_ref()
                .and_then(|rail| rail.expanded_job.clone())
        }),
        None,
        "dangling expanded_job must be cleared when absent from synced online job list"
    );
    assert_eq!(
        commands.borrow().as_slice(),
        &[TestJobCommand::Unfollow {
            session: key,
            job_id: "j-vanish".to_owned(),
        }]
    );
}

#[gpui_kit::test]
fn jobs_rail_close_falls_back_to_header_when_originating_tool_evicted(cx: &mut TestAppContext) {
    use super::host_projection::JobProjectionStatus;

    let (handle, view, _) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let key = session("one");
    let linked_key = ToolCallKey {
        session: key.clone(),
        call_id: "call-1".to_owned(),
    };

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_jobs_for_test(
                &key,
                sample_jobs_projection(
                    vec![sample_job_record(
                        "j-linked",
                        "cargo nextest",
                        JobProjectionStatus::Running,
                        None,
                        None,
                        Some(linked_key),
                        true,
                    )],
                    false,
                    None,
                ),
                cx,
            );
        });
    });
    settle(&mut cx);

    // Open Jobs Rail from the ToolCall card so return_focus records JobsReturnFocus::ToolCall.
    cx.update(|window, cx| window.click("tool-call-inspect-job-call-1", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.jobs_rail.is_some()));

    // Evict call-1 from the Session timeline while Jobs Rail is open.
    let mut evicted = preview();
    Rc::make_mut(&mut evicted.sessions[0].items)
        .retain(|item| !matches!(item, TimelineItem::Tool(call) if call.key.call_id == "call-1"));
    replace(&mut cx, &view, evicted);

    // Closing Jobs Rail must fall back to the header Jobs entry rather than the timeline container.
    cx.update(|window, cx| window.click("jobs-rail-close", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("session-jobs-rail").is_none());
        assert_eq!(
            window.find("jobs-rail-entry").focused(),
            Some(true),
            "evicted originating ToolCall must fall back to jobs-rail-entry focus"
        );
    });
}

#[gpui_kit::test]
fn jobs_rail_coalesces_adjacent_same_channel_output_chunks(cx: &mut TestAppContext) {
    use super::host_projection::{JobOutputProjection, JobProjectionStatus};
    use metis::client::{JobChunk, JobChunkChannel};

    let (handle, view, _) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let key = session("one");
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_jobs_for_test(
                &key,
                sample_jobs_projection(
                    vec![sample_job_record(
                        "j-coalesce",
                        "stream writer",
                        JobProjectionStatus::Running,
                        None,
                        None,
                        None,
                        true,
                    )],
                    false,
                    None,
                ),
                cx,
            );
            view.set_job_output_for_test(
                &key,
                "j-coalesce",
                Some(JobOutputProjection {
                    job_id: "j-coalesce".to_owned(),
                    chunks: vec![
                        JobChunk {
                            at: 1,
                            text: "hello ".to_owned(),
                            channel: Some(JobChunkChannel::Stdout),
                            gap_before: false,
                        },
                        JobChunk {
                            at: 2,
                            text: "world\n".to_owned(),
                            channel: Some(JobChunkChannel::Stdout),
                            gap_before: false,
                        },
                        JobChunk {
                            at: 3,
                            text: "after gap\n".to_owned(),
                            channel: Some(JobChunkChannel::Stdout),
                            gap_before: true,
                        },
                        JobChunk {
                            at: 4,
                            text: "err-a ".to_owned(),
                            channel: Some(JobChunkChannel::Stderr),
                            gap_before: false,
                        },
                        JobChunk {
                            at: 5,
                            text: "err-b\n".to_owned(),
                            channel: Some(JobChunkChannel::Stderr),
                            gap_before: false,
                        },
                    ],
                    buffered_bytes: 34,
                    truncated_bytes: 0,
                    next_offset: 34,
                    earliest_offset: 0,
                    total_bytes: 34,
                    lossy: false,
                    gap_detected: true,
                    spill_paths: Vec::new(),
                    following: true,
                    error: None,
                }),
                cx,
            );
        });
    });
    settle(&mut cx);

    cx.update(|window, cx| window.click("jobs-rail-entry", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.click("job-inspect-j-coalesce", cx));
    settle(&mut cx);

    cx.update(|window, _| {
        assert_eq!(
            texts_within(window, "job-output-chunk-j-coalesce-0"),
            vec!["[stdout] hello world\n".to_owned()]
        );
        assert_eq!(
            texts_within(window, "job-output-chunk-j-coalesce-1"),
            vec!["[gap] [stdout] after gap\n".to_owned()]
        );
        assert_eq!(
            texts_within(window, "job-output-chunk-j-coalesce-2"),
            vec!["[stderr] err-a err-b\n".to_owned()]
        );
        assert!(
            window.try_find("job-output-chunk-j-coalesce-3").is_none(),
            "adjacent same-channel non-gap chunks must coalesce into 3 rows, not 5"
        );
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)] // Verifies full sidebar catalog search, badges, archive toggle, and action dispatch in one Workbench.
fn sidebar_catalog_renders_cold_sessions_search_snippets_archived_toggle_and_dispatches_actions(
    cx: &mut TestAppContext,
) {
    use metis::client::{
        SessionSearchHit, SessionSearchResult, SessionSummary, WorkspaceFollowEvent,
        WorkspaceRecord, WorkspaceSnapshot,
    };

    let mut projection = preview();
    rehome_on_host(&mut projection.sessions[0], "local", "ws-1", "/work/alpha");
    let (handle, view, _) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let recorded = Rc::new(RefCell::new(Vec::<super::TestCatalogAction>::new()));
    let recorded_cb = Rc::clone(&recorded);
    let make_summary = |id: &str, title: &str, running: bool, updated_at: u64| SessionSummary {
        session_id: id.to_owned(),
        updated_at,
        running,
        agent_available: false,
        blank: false,
        cwd: Some("/work/alpha".to_owned()),
        parent_session_id: None,
        origin: None,
        format_status: None,
        title: Some(title.to_owned()),
        projections: None,
        pending_input: Vec::new(),
    };

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_catalog_action_handler_for_test(Some(Rc::new(RefCell::new(move |action| {
                recorded_cb.borrow_mut().push(action);
                true
            }))));
            view.update_catalog_for_test(
                |catalog| {
                    catalog.apply_session_list(vec![
                        make_summary("one", "Attached Live", false, 30),
                        make_summary("s-cold", "Cold Running History", true, 20),
                        make_summary("s-archived", "Archived History", false, 10),
                    ]);
                    catalog.apply_workspace_event(WorkspaceFollowEvent::Baseline(
                        WorkspaceSnapshot {
                            items: vec![WorkspaceRecord {
                                id: "ws-1".to_owned(),
                                title: "Alpha".to_owned(),
                                path: "/work/alpha".to_owned(),
                                session_ids: vec![
                                    "one".to_owned(),
                                    "s-cold".to_owned(),
                                    "s-archived".to_owned(),
                                ],
                                created_at: "2026-01-01T00:00:00Z".to_owned(),
                                updated_at: "2026-01-01T00:00:00Z".to_owned(),
                            }],
                            archived_session_ids: vec!["s-archived".to_owned()],
                            pinned_session_ids: vec!["s-cold".to_owned()],
                        },
                    ));
                },
                cx,
            );
            view.set_catalog_notice_for_test(Some("Catalog ready.".to_owned()), cx);
        });
    });
    settle(&mut cx);

    let cold_tree_id = super::navigation::catalog_session_tree_id("ws-1", "s-cold");
    let archived_tree_id = super::navigation::catalog_session_tree_id("ws-1", "s-archived");
    let tree = view.read_with(&cx, |view, cx| view.navigation.read(cx).tree_state(cx));

    // Verify cold historical session + non-color badges + notice + archived toggle + workspace New session.
    cx.update(|window, cx| {
        assert!(window.find("session-badge-pinned-s-cold").visible());
        assert!(window.find("session-badge-running-s-cold").visible());
        assert_eq!(
            window.find("session-catalog-archived-toggle").label(),
            Some("Show archived (1)")
        );
        assert!(window.find("session-catalog-notice").visible());
        let new_btn = window.find("workspace-new-session-ws-1");
        assert_eq!(new_btn.label(), Some("New session"));
        assert!(new_btn.bounds().size.height >= px(24.));
        window.click("workspace-new-session-ws-1", cx);
        window.click("session-catalog-notice-dismiss", cx);
    });
    settle(&mut cx);
    assert!(
        recorded
            .borrow()
            .contains(&super::TestCatalogAction::CreateSession {
                workspace_id: "ws-1".to_owned(),
            })
    );
    cx.update(|window, _| {
        assert!(window.try_find("session-catalog-notice").is_none());
    });

    // Click the cold historical session and verify OpenOrAttach callback + selected session actions.
    cx.update(|window, cx| {
        tree.update(cx, |tree, cx| {
            tree.set_selected_item(Some(&TreeItem::new(cold_tree_id.clone(), "")), cx);
        });
        window.render_frame(cx);
        window.click(cold_tree_id.clone(), cx);
    });
    settle(&mut cx);
    assert!(
        recorded
            .borrow()
            .contains(&super::TestCatalogAction::OpenOrAttach {
                session_id: "s-cold".to_owned(),
                workspace_id: Some("ws-1".to_owned()),
            })
    );

    cx.update(|window, cx| {
        for id in [
            "session-action-pin-s-cold",
            "session-action-archive-s-cold",
            "session-action-stop-archive-s-cold",
            "session-action-fork-s-cold",
        ] {
            let bounds = window.find(id).bounds();
            assert!(
                bounds.size.height >= px(24.) && bounds.size.width >= px(24.),
                "{id} hit target must be >= 24px: {bounds:?}"
            );
        }
        assert_eq!(
            window.find("session-action-pin-s-cold").label(),
            Some("Unpin")
        );
        window.click("session-action-pin-s-cold", cx);
        window.click("session-action-archive-s-cold", cx);
        window.click("session-action-stop-archive-s-cold", cx);
        window.click("session-action-fork-s-cold", cx);
    });
    settle(&mut cx);
    {
        let actions = recorded.borrow();
        assert!(actions.contains(&super::TestCatalogAction::TogglePin {
            session_id: "s-cold".to_owned(),
        }));
        assert!(actions.contains(&super::TestCatalogAction::Archive {
            session_id: "s-cold".to_owned(),
            stop_activity: false,
        }));
        assert!(actions.contains(&super::TestCatalogAction::Archive {
            session_id: "s-cold".to_owned(),
            stop_activity: true,
        }));
        assert!(actions.contains(&super::TestCatalogAction::Fork {
            session_id: "s-cold".to_owned(),
            at_seq: None,
        }));
    }

    // Toggle archived visibility and restore the archived session.
    cx.update(|window, cx| {
        window.click("session-catalog-archived-toggle", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            window.find("session-catalog-archived-toggle").label(),
            Some("Hide archived")
        );
        assert!(window.find("session-badge-archived-s-archived").visible());
        tree.update(cx, |tree, cx| {
            tree.set_selected_item(Some(&TreeItem::new(archived_tree_id.clone(), "")), cx);
        });
        window.render_frame(cx);
        assert_eq!(
            window.find("session-action-archive-s-archived").label(),
            Some("Restore")
        );
        window.click("session-action-archive-s-archived", cx);
    });
    settle(&mut cx);
    assert!(
        recorded
            .borrow()
            .contains(&super::TestCatalogAction::Unarchive {
                session_id: "s-archived".to_owned(),
            })
    );

    // Verify search input dispatches SetQuery, shows loading/has_more status + snippet, and clears.
    let search_input = view.read_with(&cx, |view, cx| view.navigation.read(cx).search_input(cx));
    cx.update(|window, cx| {
        search_input.update(cx, |input, cx| input.set_value("needle", window, cx));
        view.update(cx, |view, cx| {
            view.update_catalog_for_test(
                |catalog| {
                    catalog.search_overlay_mut().begin_search("needle");
                },
                cx,
            );
        });
    });
    settle(&mut cx);
    assert!(
        recorded
            .borrow()
            .contains(&super::TestCatalogAction::SetQuery("needle".to_owned()))
    );
    cx.update(|window, _| {
        assert_eq!(
            texts_within(window, "session-search-status"),
            vec!["Searching messages…".to_owned()]
        );
    });

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.update_catalog_for_test(
                |catalog| {
                    catalog.search_overlay_mut().apply_result(
                        "needle",
                        SessionSearchResult {
                            items: vec![SessionSearchHit {
                                session_id: "s-cold".to_owned(),
                                snippet: "matched needle snippet".to_owned(),
                            }],
                            has_more: true,
                        },
                    );
                },
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(
            texts_within(window, "session-search-status"),
            vec!["Showing top message matches".to_owned()]
        );
        assert!(window.find("session-snippet-s-cold").visible());
        window.click("session-search-clear", cx);
    });
    settle(&mut cx);
    assert!(
        recorded
            .borrow()
            .contains(&super::TestCatalogAction::SetQuery(String::new()))
    );
}

#[gpui_kit::test]
fn timeline_completed_turn_checkpoint_exposes_fork_from_here_and_dispatches_seq(
    cx: &mut TestAppContext,
) {
    let mut projection = two_turn_preview();
    projection.sessions[0].active_turn = None;
    projection.sessions[0].execution = ExecutionState::Succeeded;
    let key = projection.sessions[0].key.clone();
    let (handle, view, _) = open_preview(cx, projection.clone());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let recorded = Rc::new(RefCell::new(Vec::<super::TestCatalogAction>::new()));
    let recorded_cb = Rc::clone(&recorded);
    let mut jobs = sample_jobs_projection(Vec::new(), false, None);
    jobs.turn_checkpoints = BTreeMap::from([(1, 4), (2, 9)]);

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_catalog_action_handler_for_test(Some(Rc::new(RefCell::new(move |action| {
                recorded_cb.borrow_mut().push(action);
                true
            }))));
            view.set_jobs_for_test(&key, jobs.clone(), cx);
        });
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        let fork_1 = window.find("turn-checkpoint-fork-1");
        let fork_2 = window.find("turn-checkpoint-fork-2");
        assert_eq!(fork_1.label(), Some("Fork from here"));
        assert_eq!(fork_2.label(), Some("Fork from here"));
        assert!(fork_1.bounds().size.height >= px(24.));
        assert!(fork_2.bounds().size.height >= px(24.));
        window.click("turn-checkpoint-fork-1", cx);
        window.click("turn-checkpoint-fork-2", cx);
    });
    settle(&mut cx);

    assert_eq!(
        recorded.borrow().as_slice(),
        &[
            super::TestCatalogAction::Fork {
                session_id: "one".to_owned(),
                at_seq: Some(4),
            },
            super::TestCatalogAction::Fork {
                session_id: "one".to_owned(),
                at_seq: Some(9),
            },
        ]
    );

    // Offline session disables checkpoint fork without dispatching.
    let mut offline = projection.clone();
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    cx.update(|window, cx| {
        assert_eq!(window.find("turn-checkpoint-fork-1").disabled(), Some(true));
        window.click("turn-checkpoint-fork-1", cx);
    });
    settle(&mut cx);
    assert_eq!(recorded.borrow().len(), 2);

    // An active turn does not expose a completed-turn checkpoint fork action.
    let mut active = projection;
    active.sessions[0].active_turn = Some(ActiveTurn {
        number: 2,
        steps: 1,
    });
    active.sessions[0].execution = ExecutionState::Running;
    replace(&mut cx, &view, active);
    cx.update(|window, _| {
        assert!(window.find("turn-checkpoint-fork-1").visible());
        assert!(window.try_find("turn-checkpoint-fork-2").is_none());
    });
}

#[test]
fn persisted_device_id_and_uuid_v4_nonce_survive_restarts_without_collision() {
    let dir = std::env::temp_dir().join(format!(
        "metis-device-id-test-{}-{}",
        std::process::id(),
        super::generate_uuid_v4(1)
    ));
    let first = super::load_or_create_device_id(&dir, || "device-stable-abc".to_owned());
    assert_eq!(first, "device-stable-abc");
    let second = super::load_or_create_device_id(&dir, || "must-not-replace".to_owned());
    assert_eq!(second, "device-stable-abc");
    let _ = std::fs::remove_dir_all(&dir);

    let uuid_a = super::generate_uuid_v4(1);
    let uuid_b = super::generate_uuid_v4(2);
    assert_eq!(uuid_a.len(), 36);
    assert_eq!(uuid_a.as_bytes()[14], b'4');
    assert_ne!(uuid_a, uuid_b);
}

#[gpui_kit::test]
fn composer_prune_and_reopen_never_repeats_request_id(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview_with(cx, preview(), EffectResult::PromptSubmitted);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    set_draft(&mut cx, &view, "first prompt before prune", 0..0);
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);
    let first_id = match intents.borrow().as_slice() {
        [SessionIntent::Send { request_id, .. }] => request_id.clone(),
        other => panic!("expected first Send intent, got {other:?}"),
    };
    settle_prompt_for_test(&mut cx, &view, &first_id, true);
    settle(&mut cx);

    // Simulate 16-session LRU eviction pruning session("one") from Composer, then re-opening it.
    let mut evicted = preview();
    evicted.sessions.retain(|s| s.key != session("one"));
    replace(&mut cx, &view, evicted);
    replace(&mut cx, &view, preview());

    set_draft(&mut cx, &view, "prompt after prune and reopen", 0..0);
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);
    let second_id = match intents.borrow().as_slice() {
        [_, SessionIntent::Send { request_id, .. }] => request_id.clone(),
        other => panic!("expected second Send intent, got {other:?}"),
    };
    assert_ne!(
        first_id, second_id,
        "requestId must never repeat after Composer::prune removes and re-opens a session"
    );
}

#[gpui_kit::test]
fn stop_and_clear_queue_marks_rows_removing_without_recovering_into_draft(cx: &mut TestAppContext) {
    let mut running = preview();
    running.sessions[0].execution = ExecutionState::Running;
    let (handle, view, intents) = open_preview(cx, running);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![host_queue_item(
            "q1",
            "Original queued text",
            QueuePlacement::Queued,
            None,
        )],
        false,
    );
    // Dirty the queued row before clicking Stop & clear queue.
    set_queue_text(&mut cx, &view, "q1", "Unsaved edit on cleared row");
    cx.update(|window, cx| window.click("session-stop-clear-queue", cx));
    settle(&mut cx);
    assert_eq!(intents.borrow().len(), 1);

    // Host clears the queue: because Composer marked q1 as removing, its text must NOT
    // be recovered into the Composer draft textarea.
    set_host_queue(&mut cx, &view, &session("one"), Vec::new(), false);
    assert_eq!(input(&view, &cx).read_with(&cx, |i, _| i.value()), "");
}

#[gpui_kit::test]
fn explicit_queue_remove_transfers_focus_while_host_dequeue_does_not_steal_focus(
    cx: &mut TestAppContext,
) {
    let (handle, view, _intents) = open_preview(cx, queued_preview());
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![
            host_queue_item("q1", "First item", QueuePlacement::Queued, None),
            host_queue_item("q2", "Second item", QueuePlacement::Queued, None),
            host_queue_item("q3", "Third item", QueuePlacement::Queued, None),
        ],
        false,
    );

    // 1. Host-driven dequeue while Composer input holds focus must NOT steal focus into Queue.
    let composer_input = input(&view, &cx);
    cx.update(|window, cx| {
        composer_input.read(cx).focus_handle(cx).focus(window, cx);
    });
    settle(&mut cx);
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![
            host_queue_item("q2", "Second item", QueuePlacement::Queued, None),
            host_queue_item("q3", "Third item", QueuePlacement::Queued, None),
        ],
        false,
    );
    cx.update(|window, cx| {
        assert!(
            composer_input.read(cx).focus_handle(cx).is_focused(window),
            "Host-driven dequeue must not steal focus from Composer"
        );
    });

    // 2. Host-driven dequeue of a focused queue row must NOT transfer focus into another queue row.
    let q2 = queue_input(&view, &cx, "q2");
    let q3 = queue_input(&view, &cx, "q3");
    cx.update(|window, cx| {
        q2.read(cx).focus_handle(cx).focus(window, cx);
    });
    settle(&mut cx);
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![host_queue_item(
            "q3",
            "Third item",
            QueuePlacement::Queued,
            None,
        )],
        false,
    );
    cx.update(|window, cx| {
        assert!(
            !q3.read(cx).focus_handle(cx).is_focused(window),
            "Host-driven dequeue must not move focus into another Queue row"
        );
    });

    // 3. Explicit Remove on focused q2 transfers focus to surviving adjacent q3.
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![
            host_queue_item("q2", "Second item", QueuePlacement::Queued, None),
            host_queue_item("q3", "Third item", QueuePlacement::Queued, None),
        ],
        false,
    );
    let q2 = queue_input(&view, &cx, "q2");
    let q3 = queue_input(&view, &cx, "q3");
    cx.update(|window, cx| {
        q2.read(cx).focus_handle(cx).focus(window, cx);
        window.render_frame(cx);
        window.click("queue-remove:q2", cx);
    });
    settle(&mut cx);
    set_host_queue(
        &mut cx,
        &view,
        &session("one"),
        vec![host_queue_item(
            "q3",
            "Third item",
            QueuePlacement::Queued,
            None,
        )],
        false,
    );
    cx.update(|window, cx| {
        assert!(q3.read(cx).focus_handle(cx).is_focused(window));
    });

    // 4. Explicit Remove on the last focused row q3 returns focus to the Composer main input.
    cx.update(|window, cx| window.click("queue-remove:q3", cx));
    settle(&mut cx);
    set_host_queue(&mut cx, &view, &session("one"), Vec::new(), false);
    cx.update(|window, cx| {
        assert!(composer_input.read(cx).focus_handle(cx).is_focused(window));
    });
}

#[test]
fn session_permission_state_handles_visibility_custom_unknown_switching_and_risk() {
    use metis::client::{
        PERMISSION_PRESET_AUTO, PERMISSION_PRESET_CUSTOM, PERMISSION_PRESET_DANGER_FULL_ACCESS,
        PermissionSelection,
    };

    use super::{PermissionCatalogState, SessionPermissionState};
    use crate::workbench::preview::permission_catalog;

    // Missing `permissions` projection stays hidden even with a Ready catalog.
    let missing_projection = SessionPermissionState {
        selection: None,
        catalog: PermissionCatalogState::Ready(permission_catalog()),
        pending_preset: None,
        last_error: None,
    };
    assert!(!missing_projection.is_visible());
    assert!(!missing_projection.can_switch(ConnectionState::Online));
    assert_eq!(missing_projection.display_name(), None);

    // Unsupported catalog hides the control even when a selection exists.
    let unsupported = SessionPermissionState {
        selection: Some(PermissionSelection {
            current_value: "workspace-write".to_owned(),
        }),
        catalog: PermissionCatalogState::Unsupported,
        pending_preset: None,
        last_error: None,
    };
    assert!(!unsupported.is_visible());
    assert!(!unsupported.can_switch(ConnectionState::Online));

    // Ready catalog resolves human names, descriptions, and online-only switching.
    let ready = SessionPermissionState {
        selection: Some(PermissionSelection {
            current_value: "workspace-write".to_owned(),
        }),
        catalog: PermissionCatalogState::Ready(permission_catalog()),
        pending_preset: None,
        last_error: None,
    };
    assert!(ready.is_visible());
    assert!(!ready.is_custom());
    assert!(!ready.is_unknown_preset());
    assert_eq!(ready.display_name().as_deref(), Some("Workspace Write"));
    assert!(ready.description_for("workspace-write").is_some());
    assert!(ready.can_switch(ConnectionState::Online));
    assert!(!ready.can_switch(ConnectionState::Offline));

    // Derived `custom` displays read-only while allowing switches to selectable presets.
    let custom = SessionPermissionState {
        selection: Some(PermissionSelection {
            current_value: PERMISSION_PRESET_CUSTOM.to_owned(),
        }),
        ..ready.clone()
    };
    assert!(custom.is_visible());
    assert!(custom.is_custom());
    assert!(!custom.is_unknown_preset());
    assert_eq!(custom.display_name().as_deref(), Some("Custom"));
    assert!(!custom.is_selectable(PERMISSION_PRESET_CUSTOM));
    assert!(custom.is_selectable("read-only"));
    assert!(custom.can_switch(ConnectionState::Online));

    // Unknown preset falls back gracefully to its raw key while staying switchable.
    let unknown = SessionPermissionState {
        selection: Some(PermissionSelection {
            current_value: "team-future-preset".to_owned(),
        }),
        ..ready.clone()
    };
    assert!(unknown.is_visible());
    assert!(!unknown.is_custom());
    assert!(unknown.is_unknown_preset());
    assert_eq!(
        unknown.display_name().as_deref(),
        Some("team-future-preset")
    );
    assert!(unknown.can_switch(ConnectionState::Online));

    // In-flight switch disables duplicate switching while preserving current selection.
    let switching = SessionPermissionState {
        pending_preset: Some("read-only".to_owned()),
        ..ready
    };
    assert!(switching.is_switching());
    assert!(!switching.can_switch(ConnectionState::Online));

    // High-risk confirmation boundary covers `danger-full-access` and live `auto` only.
    assert!(SessionPermissionState::requires_confirmation(
        PERMISSION_PRESET_DANGER_FULL_ACCESS
    ));
    assert!(SessionPermissionState::requires_confirmation(
        PERMISSION_PRESET_AUTO
    ));
    assert!(!SessionPermissionState::requires_confirmation("read-only"));
    assert!(!SessionPermissionState::requires_confirmation(
        "workspace-write"
    ));
    assert!(!SessionPermissionState::requires_confirmation(
        PERMISSION_PRESET_CUSTOM
    ));
}

fn permission_preview_with_auto() -> WorkbenchProjection {
    use metis::client::{PERMISSION_PRESET_AUTO, PermissionCatalog, PermissionPresetOption};

    use super::PermissionCatalogState;

    let mut initial = preview();
    let base = crate::workbench::preview::permission_catalog();
    let mut options = base.options.clone();
    options.push(PermissionPresetOption {
        value: PERMISSION_PRESET_AUTO.to_owned(),
        name: "Auto".to_owned(),
        description: Some("Model-reviewed automatic execution for this session.".to_owned()),
    });
    let catalog = Rc::new(PermissionCatalog {
        default_options: base.default_options.clone(),
        options,
        default_preset: "workspace-write".to_owned(),
    });
    for sess in &mut initial.sessions {
        sess.permission.catalog = PermissionCatalogState::Ready(Rc::clone(&catalog));
    }
    initial
}

#[gpui_kit::test]
fn workbench_permission_request_and_high_risk_confirmation_flow(cx: &mut TestAppContext) {
    use metis::client::{
        PERMISSION_PRESET_AUTO, PERMISSION_PRESET_CUSTOM, PERMISSION_PRESET_DANGER_FULL_ACCESS,
    };

    let initial = permission_preview_with_auto();
    let (handle, view, intents) = open_preview(cx, initial);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let key_one = session("one");
    let request = |cx: &mut gpui_kit::VisualTestContext, preset: &str| {
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.request_session_permission_preset(
                    &key_one,
                    preset.to_owned(),
                    None,
                    window,
                    cx,
                )
            })
        })
    };

    view.read_with(&cx, |view, _| {
        let active = view
            .active_session_projection()
            .expect("active session projection");
        assert_eq!(active.permission.current_value(), Some("workspace-write"));
        assert_eq!(
            active.permission.display_name().as_deref(),
            Some("Workspace Write")
        );
    });

    // Reserved `custom` is rejected synchronously without emitting an intent or dialog.
    assert_eq!(
        request(&mut cx, PERMISSION_PRESET_CUSTOM),
        EffectResult::Unavailable
    );
    assert!(intents.borrow().is_empty());

    // `danger-full-access` opens confirmation without dispatching; cancel aborts cleanly.
    assert_eq!(
        request(&mut cx, PERMISSION_PRESET_DANGER_FULL_ACCESS),
        EffectResult::Recorded
    );
    assert!(intents.borrow().is_empty());
    view.read_with(&cx, |view, _| {
        let pending = view
            .pending_permission_confirmation()
            .expect("danger confirmation open");
        assert_eq!(pending.preset, PERMISSION_PRESET_DANGER_FULL_ACCESS);
        assert_eq!(pending.display_name, "Full Access");
    });
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.cancel_pending_permission_confirmation(false, window, cx);
        });
    });
    assert!(intents.borrow().is_empty());
    view.read_with(&cx, |view, _| {
        assert!(view.pending_permission_confirmation().is_none());
    });

    // Live `auto` also requires confirmation; confirming dispatches and marks switching pending.
    assert_eq!(
        request(&mut cx, PERMISSION_PRESET_AUTO),
        EffectResult::Recorded
    );
    let confirmed = cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.confirm_pending_permission_preset(window, cx)
        })
    });
    assert_eq!(confirmed, EffectResult::Recorded);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::SelectPermissionPreset {
            session: key_one.clone(),
            generation: 1,
            preset: PERMISSION_PRESET_AUTO.to_owned(),
        }]
    );
    view.read_with(&cx, |view, _| {
        assert!(view.pending_permission_confirmation().is_none());
        let active = view.active_session_projection().expect("active projection");
        assert_eq!(
            active.permission.pending_preset.as_deref(),
            Some(PERMISSION_PRESET_AUTO)
        );
    });

    // Duplicate switch while pending is blocked (`STA-03`).
    assert_eq!(request(&mut cx, "read-only"), EffectResult::Unavailable);
}

#[gpui_kit::test]
fn workbench_permission_low_risk_dispatch_and_stale_confirmation_reconciliation(
    cx: &mut TestAppContext,
) {
    use metis::client::PERMISSION_PRESET_DANGER_FULL_ACCESS;

    let initial = permission_preview_with_auto();
    let (handle, view, intents) = open_preview(cx, initial.clone());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let key_one = session("one");
    let key_two = session("two");

    // Low-risk preset (`read-only`) dispatches directly without confirmation.
    let safe_res = cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.request_session_permission_preset(
                &key_one,
                "read-only".to_owned(),
                None,
                window,
                cx,
            )
        })
    });
    assert_eq!(safe_res, EffectResult::Recorded);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::SelectPermissionPreset {
            session: key_one.clone(),
            generation: 1,
            preset: "read-only".to_owned(),
        }]
    );
    view.read_with(&cx, |view, _| {
        assert!(view.pending_permission_confirmation().is_none());
    });

    // Switching Session or going Offline invalidates an open high-risk confirmation (fail-closed).
    replace(&mut cx, &view, initial.clone());
    let _ = cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.request_session_permission_preset(
                &key_one,
                PERMISSION_PRESET_DANGER_FULL_ACCESS.to_owned(),
                None,
                window,
                cx,
            )
        })
    });
    view.read_with(&cx, |view, _| {
        assert!(view.pending_permission_confirmation().is_some());
    });
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.open_session(key_two.clone(), window, cx);
        });
    });
    view.read_with(&cx, |view, _| {
        assert!(view.pending_permission_confirmation().is_none());
    });

    let _ = cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.request_session_permission_preset(
                &key_two,
                PERMISSION_PRESET_DANGER_FULL_ACCESS.to_owned(),
                None,
                window,
                cx,
            )
        })
    });
    let mut offline = initial;
    for sess in &mut offline.sessions {
        sess.connection = ConnectionState::Offline;
    }
    replace(&mut cx, &view, offline);
    view.read_with(&cx, |view, _| {
        assert!(view.pending_permission_confirmation().is_none());
    });
}

#[gpui_kit::test]
fn composer_permission_selector_hidden_when_unsupported_or_missing_projection(
    cx: &mut TestAppContext,
) {
    use metis::client::PermissionSelection;

    // 1. Missing `permissions` projection keeps the trigger hidden even with a Ready catalog.
    let mut missing = permission_preview_with_auto();
    missing.sessions[0].permission.selection = None;
    let (handle, view, _) = open_preview(cx, missing);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window.try_find("permission-preset").is_none(),
            "permission trigger must stay hidden when permissions projection is absent"
        );
    });

    // 2. Unsupported catalog hides the control even when a selection exists.
    let mut unsupported = permission_preview_with_auto();
    unsupported.sessions[0].permission.selection = Some(PermissionSelection {
        current_value: "workspace-write".to_owned(),
    });
    unsupported.sessions[0].permission.catalog = PermissionCatalogState::Unsupported;
    replace(&mut cx, &view, unsupported);
    cx.update(|window, _| {
        assert!(
            window.try_find("permission-preset").is_none(),
            "permission trigger must stay hidden when catalog is Unsupported"
        );
    });
}

fn pick_permission_menu_item(
    cx: &mut VisualTestContext,
    permission_focus: &FocusHandle,
    index: usize,
) {
    cx.update(|window, cx| {
        window.focus(permission_focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        window.within("popup-menu").click(index, cx);
    });
    settle(cx);
}

#[gpui_kit::test]
fn composer_permission_selector_interactive_low_risk_dispatch(cx: &mut TestAppContext) {
    use metis::client::PermissionSelection;

    let initial = permission_preview_with_auto();
    let (handle, view, intents) = open_preview(cx, initial.clone());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let key_one = session("one");
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let permission_focus = composer.read_with(&cx, super::composer::Composer::permission_focus);

    // Trigger renders active preset, marks it checked, and ignores redundant click on active preset.
    cx.update(|window, cx| {
        window.activate_window();
        window.focus(&permission_focus, cx);
        window.render_frame(cx);
        assert_eq!(
            window.find("permission-preset").label(),
            Some("Permission preset: Workspace Write")
        );
        window.press("enter", cx);
        let menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).checked(), Some(false));
        assert_eq!(menu.find(1usize).checked(), Some(true));
        assert_eq!(menu.find(2usize).checked(), Some(false));
        assert_eq!(menu.find(3usize).checked(), Some(false));
        window.within("popup-menu").click(1usize, cx);
    });
    settle(&mut cx);
    assert!(
        intents.borrow().is_empty(),
        "selecting the already-active preset must not dispatch a redundant RPC"
    );

    // Low-risk switch (`workspace-write` -> `read-only`) dispatches directly without Dialog.
    pick_permission_menu_item(&mut cx, &permission_focus, 0usize);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::SelectPermissionPreset {
            session: key_one,
            generation: 1,
            preset: "read-only".to_owned(),
        }]
    );
    cx.update(|window, cx| {
        assert!(!window.has_active_dialog(cx));
    });

    // Host projection confirmation refreshes trigger label live.
    let mut after_read_only = initial;
    after_read_only.sessions[0].permission.selection = Some(PermissionSelection {
        current_value: "read-only".to_owned(),
    });
    replace(&mut cx, &view, after_read_only);
    cx.update(|window, _| {
        assert_eq!(
            window.find("permission-preset").label(),
            Some("Permission preset: Read Only")
        );
    });
}

#[gpui_kit::test]
fn composer_permission_selector_high_risk_dialog_checkbox_cancel_escape_confirm_and_fail_closed(
    cx: &mut TestAppContext,
) {
    use metis::client::PERMISSION_PRESET_AUTO;

    let initial = permission_preview_with_auto();
    let (handle, view, intents) = open_preview(cx, initial.clone());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let key_one = session("one");
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let permission_focus = composer.read_with(&cx, super::composer::Composer::permission_focus);

    cx.update(|window, _| window.activate_window());

    // 1. `danger-full-access`: opens Dialog with unchecked gate; Cancel closes without dispatch and restores focus.
    pick_permission_menu_item(&mut cx, &permission_focus, 2usize);
    assert!(intents.borrow().is_empty());
    cx.update(|window, cx| {
        assert!(window.has_active_dialog(cx));
        assert!(window.try_find("permission-confirm-dialog").is_some());
        assert_eq!(window.find("permission-confirm-ack").checked(), Some(false));
        assert_eq!(
            window.find("permission-confirm-submit").disabled(),
            Some(true)
        );
        window.click("permission-confirm-submit", cx);
        window.press("enter", cx);
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
    cx.update(|window, cx| {
        assert!(window.has_active_dialog(cx));
        window.click("permission-confirm-ack", cx);
        window.render_frame(cx);
        assert_eq!(window.find("permission-confirm-ack").checked(), Some(true));
        assert_ne!(
            window.find("permission-confirm-submit").disabled(),
            Some(true)
        );
        window.click("permission-confirm-cancel", cx);
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
    cx.update(|window, cx| {
        assert!(!window.has_active_dialog(cx));
        assert!(permission_focus.is_focused(window));
    });

    // 2. Reopening resets checkbox to unchecked; Escape cancels cleanly and restores focus.
    pick_permission_menu_item(&mut cx, &permission_focus, 2usize);
    cx.update(|window, cx| {
        assert!(window.has_active_dialog(cx));
        assert_eq!(window.find("permission-confirm-ack").checked(), Some(false));
        assert_eq!(
            window.find("permission-confirm-submit").disabled(),
            Some(true)
        );
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
    cx.update(|window, cx| {
        assert!(!window.has_active_dialog(cx));
        assert!(permission_focus.is_focused(window));
    });

    // 3. Dynamic `auto`: checkbox enables Confirm; confirming dispatches and restores focus.
    pick_permission_menu_item(&mut cx, &permission_focus, 3usize);
    cx.update(|window, cx| {
        assert!(window.has_active_dialog(cx));
        assert_eq!(
            window.find("permission-confirm-submit").label(),
            Some("Enable Auto Review")
        );
        window.click("permission-confirm-ack", cx);
        window.render_frame(cx);
        window.click("permission-confirm-submit", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::SelectPermissionPreset {
            session: key_one,
            generation: 1,
            preset: PERMISSION_PRESET_AUTO.to_owned(),
        }]
    );
    cx.update(|window, cx| {
        assert!(!window.has_active_dialog(cx));
        assert!(permission_focus.is_focused(window));
    });

    // 4. Fail-closed: going Offline while Dialog is open auto-closes it without dispatching.
    replace(&mut cx, &view, initial.clone());
    pick_permission_menu_item(&mut cx, &permission_focus, 2usize);
    cx.update(|window, cx| assert!(window.has_active_dialog(cx)));
    let mut offline = initial;
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(!window.has_active_dialog(cx));
        assert_eq!(window.find("permission-preset").disabled(), Some(true));
    });
    assert_eq!(intents.borrow().len(), 1);
}

#[gpui_kit::test]
fn composer_permission_selector_handles_custom_unknown_and_live_sync(cx: &mut TestAppContext) {
    use metis::client::{
        PERMISSION_PRESET_CUSTOM, PERMISSION_PRESET_DANGER_FULL_ACCESS, PermissionSelection,
    };

    let base = permission_preview_with_auto();
    let key_one = session("one");

    let mut custom_proj = base.clone();
    custom_proj.sessions[0].permission.selection = Some(PermissionSelection {
        current_value: PERMISSION_PRESET_CUSTOM.to_owned(),
    });
    let (handle, view, intents) = open_preview(cx, custom_proj);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let permission_focus = composer.read_with(&cx, super::composer::Composer::permission_focus);

    // `custom` displays read-only, is NOT offered as a target, and allows switching to `workspace-write`.
    cx.update(|window, cx| {
        window.activate_window();
        assert_ne!(window.find("permission-preset").disabled(), Some(true));
        assert_eq!(
            window.find("permission-preset").label(),
            Some("Permission preset: Custom (read-only derived permissions)")
        );
        window.focus(&permission_focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let menu = window.within("popup-menu");
        assert_eq!(
            menu.find(0usize).label(),
            Some("Custom permissions active (read-only). Select a preset to replace.")
        );
        assert_eq!(menu.find(2usize).checked(), Some(false));
        assert_eq!(menu.find(3usize).checked(), Some(false));
        assert!(menu.try_find(6usize).is_none());
        window.within("popup-menu").click(3usize, cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::SelectPermissionPreset {
            session: key_one,
            generation: 1,
            preset: "workspace-write".to_owned(),
        }]
    );

    // Unknown preset displays raw fallback and stays switchable.
    let mut unknown_proj = base.clone();
    unknown_proj.sessions[0].permission.selection = Some(PermissionSelection {
        current_value: "team-future-preset".to_owned(),
    });
    replace(&mut cx, &view, unknown_proj);
    cx.update(|window, _| {
        assert_ne!(window.find("permission-preset").disabled(), Some(true));
        assert_eq!(
            window.find("permission-preset").label(),
            Some("Permission preset: team-future-preset")
        );
    });

    // Cross-client projection update refreshes trigger label live without stealing input focus.
    let input_focus = composer.read_with(&cx, super::composer::Composer::input_focus);
    cx.update(|window, cx| {
        window.focus(&input_focus, cx);
        window.render_frame(cx);
        assert!(input_focus.is_focused(window));
    });
    let mut synced = base;
    synced.sessions[0].permission.selection = Some(PermissionSelection {
        current_value: PERMISSION_PRESET_DANGER_FULL_ACCESS.to_owned(),
    });
    replace(&mut cx, &view, synced);
    cx.update(|window, _| {
        assert_eq!(
            window.find("permission-preset").label(),
            Some("Permission preset: Full Access")
        );
        assert!(input_focus.is_focused(window));
    });
}

#[gpui_kit::test]
fn composer_permission_selector_handles_loading_switching_offline_and_failed_retry(
    cx: &mut TestAppContext,
) {
    use std::cell::Cell;

    let base = permission_preview_with_auto();
    let (handle, view, _) = open_preview(cx, base.clone());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let permission_focus = composer.read_with(&cx, super::composer::Composer::permission_focus);

    // Loading catalog disables trigger while preserving current preset fallback.
    let mut loading_proj = base.clone();
    loading_proj.sessions[0].permission.catalog = PermissionCatalogState::Loading;
    replace(&mut cx, &view, loading_proj);
    cx.update(|window, _| {
        assert_eq!(window.find("permission-preset").disabled(), Some(true));
        assert_eq!(
            window.find("permission-preset").label(),
            Some("Permission preset: workspace-write, loading options")
        );
    });

    // Switching (`pending_preset`) disables trigger and shows switching state.
    let mut switching_proj = base.clone();
    switching_proj.sessions[0].permission.pending_preset = Some("read-only".to_owned());
    replace(&mut cx, &view, switching_proj);
    cx.update(|window, _| {
        assert_eq!(window.find("permission-preset").disabled(), Some(true));
        assert_eq!(
            window.find("permission-preset").label(),
            Some("Permission preset: Workspace Write, switching")
        );
    });

    // Offline disables trigger with honest offline hint.
    let mut offline_proj = base.clone();
    offline_proj.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline_proj);
    cx.update(|window, _| {
        assert_eq!(window.find("permission-preset").disabled(), Some(true));
        assert_eq!(
            window.find("permission-preset").label(),
            Some("Permission preset: Workspace Write, offline — reconnect to Host to change")
        );
    });

    // Failed catalog shows bounded error + retry action without fabricating presets.
    let retry_calls = Rc::new(Cell::new(0usize));
    let retry_counter = Rc::clone(&retry_calls);
    view.update(&mut cx, |view, _| {
        view.set_permission_catalog_retry_for_test(Some(Rc::new(move || {
            retry_counter.set(retry_counter.get() + 1);
        })));
    });
    let mut failed_proj = base;
    failed_proj.sessions[0].permission.catalog =
        PermissionCatalogState::Failed("Host failed to load permission presets.".to_owned());
    replace(&mut cx, &view, failed_proj);
    cx.update(|window, cx| {
        window.activate_window();
        assert!(window.try_find("permission-preset-error").is_some());
        assert!(window.try_find("permission-preset-retry").is_some());
        assert_ne!(window.find("permission-preset").disabled(), Some(true));
        window.click("permission-preset-retry", cx);
    });
    settle(&mut cx);
    assert_eq!(retry_calls.get(), 1);
    cx.update(|window, cx| {
        window.focus(&permission_focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let menu = window.within("popup-menu");
        assert_eq!(menu.find(2usize).label(), Some("Retry loading permissions"));
        assert!(menu.try_find(3usize).is_none());
        window.within("popup-menu").click(2usize, cx);
    });
    settle(&mut cx);
    assert_eq!(retry_calls.get(), 2);
}

#[gpui_kit::test]
fn composer_permission_active_high_risk_preset_with_last_error_is_noop(cx: &mut TestAppContext) {
    use metis::client::{PERMISSION_PRESET_DANGER_FULL_ACCESS, PermissionSelection};

    let mut initial = permission_preview_with_auto();
    initial.sessions[0].permission.selection = Some(PermissionSelection {
        current_value: PERMISSION_PRESET_DANGER_FULL_ACCESS.to_owned(),
    });
    initial.sessions[0].permission.last_error =
        Some("Switching permission preset timed out. Try again.".to_owned());

    let (handle, view, intents) = open_preview(cx, initial);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let permission_focus = composer.read_with(&cx, super::composer::Composer::permission_focus);

    cx.update(|window, _| {
        window.activate_window();
        assert!(window.try_find("permission-preset-error").is_some());
        assert!(window.try_find("composer-feedback").is_none());
    });

    // Clicking the already-active high-risk preset while `last_error` is set must be a no-op
    // rather than opening a deadlocked confirmation Dialog.
    pick_permission_menu_item(&mut cx, &permission_focus, 2usize);
    assert!(intents.borrow().is_empty());
    view.read_with(&cx, |view, _| {
        assert!(view.pending_permission_confirmation().is_none());
    });
    cx.update(|window, cx| {
        assert!(!window.has_active_dialog(cx));
    });
}

#[gpui_kit::test]
fn composer_permission_async_catalog_removing_auto_closes_dialog_without_stealing_composer_focus(
    cx: &mut TestAppContext,
) {
    use metis::client::PERMISSION_PRESET_AUTO;

    let initial = permission_preview_with_auto();
    let (handle, view, intents) = open_preview(cx, initial.clone());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let permission_focus = composer.read_with(&cx, super::composer::Composer::permission_focus);
    let input_focus = composer.read_with(&cx, super::composer::Composer::input_focus);

    cx.update(|window, _| window.activate_window());

    // Open confirmation Dialog for dynamic `auto`.
    pick_permission_menu_item(&mut cx, &permission_focus, 3usize);
    cx.update(|window, cx| {
        assert!(window.has_active_dialog(cx));
    });
    view.read_with(&cx, |view, _| {
        assert_eq!(
            view.pending_permission_confirmation()
                .map(|pending| pending.preset.as_str()),
            Some(PERMISSION_PRESET_AUTO)
        );
    });

    // Async Host catalog refresh removes `auto` (no `window` handle available at update site).
    let without_auto = Rc::new(crate::workbench::preview::permission_catalog());
    view.update(&mut cx, |view, cx| {
        view.apply_permission_catalog_to_sessions(
            &PermissionCatalogState::Ready(Rc::clone(&without_auto)),
            cx,
        );
    });
    settle(&mut cx);

    view.read_with(&cx, |view, _| {
        assert!(view.pending_permission_confirmation().is_none());
    });
    cx.update(|window, cx| {
        assert!(!window.has_active_dialog(cx));
        window.focus(&input_focus, cx);
        window.render_frame(cx);
        assert!(input_focus.is_focused(window));
    });

    // Subsequent streaming `replace_projection` must NOT steal focus from Composer input.
    let mut streaming = initial;
    for sess in &mut streaming.sessions {
        sess.permission.catalog = PermissionCatalogState::Ready(Rc::clone(&without_auto));
    }
    Rc::make_mut(&mut streaming.sessions[0].items).push(TimelineItem::Model {
        id: "stream:permission-focus-check:1".to_owned(),
        markdown: "Streaming reply chunk".into(),
    });
    replace(&mut cx, &view, streaming);
    cx.update(|window, cx| {
        assert!(!window.has_active_dialog(cx));
        assert!(
            input_focus.is_focused(window),
            "streaming projection must not steal Composer input focus after async Dialog close"
        );
    });
    assert!(intents.borrow().is_empty());
}

fn standalone_approval_projection(
    approval_id: &str,
    generation: u64,
    tool_name: &str,
    reason: Option<&str>,
    state: StandaloneApprovalState,
    last_error: Option<&str>,
) -> StandaloneApprovalProjection {
    StandaloneApprovalProjection {
        approval_id: approval_id.to_owned(),
        live_event_id: state.is_active_blocking().then(|| approval_id.to_owned()),
        generation,
        tool_name: tool_name.into(),
        reason: reason.map(Into::into),
        state,
        last_error: last_error.map(str::to_owned),
    }
}

fn standalone_preview(approval: StandaloneApprovalProjection) -> WorkbenchProjection {
    let mut projection = preview();
    projection.sessions[0].generation = approval.generation.max(1);
    Rc::make_mut(&mut projection.sessions[0].items)
        .retain(|item| !matches!(item, TimelineItem::Tool(_)));
    projection.sessions[0].standalone_approvals = vec![approval];
    projection
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn standalone_approval_renders_without_tool_card_or_source_link_and_dispatches_intents(
    cx: &mut TestAppContext,
) {
    let pending = standalone_approval_projection(
        "ev-standalone-1",
        3,
        "mcp_deploy\n\tservice",
        Some("Deploy\x1b staging release"),
        StandaloneApprovalState::Pending,
        Some("Host busy; try again"),
    );
    let (handle, view, intents) = open_preview(cx, standalone_preview(pending.clone()));
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    cx.update(|window, cx| {
        assert!(
            window
                .find("approval-dock-standalone-ev-standalone-1")
                .visible()
        );
        assert_eq!(
            label_text_in(window, "approval-tool-standalone-ev-standalone-1").as_deref(),
            Some("mcp_deploy service")
        );
        assert_eq!(
            label_text_in(window, "approval-reason-standalone-ev-standalone-1").as_deref(),
            Some("Reason: Deploy staging release")
        );
        assert_eq!(
            label_text_in(window, "approval-error-standalone-ev-standalone-1").as_deref(),
            Some("Error: Host busy; try again")
        );
        assert!(
            window
                .try_find("approval-badge-standalone-ev-standalone-1")
                .is_none()
        );
        assert!(window.try_find("approval-source-ev-standalone-1").is_none());
        assert!(
            window
                .try_find("approval-source-standalone-ev-standalone-1")
                .is_none()
        );
        assert!(
            window
                .try_find("approval-dismiss-standalone-ev-standalone-1")
                .is_none()
        );
        assert!(
            !test_support::texts(window)
                .iter()
                .any(|item| item.text().contains("View tool call")),
            "standalone approval must never render View tool call"
        );
        assert!(
            window.try_find("tool-call-ev-standalone-1").is_none()
                && window.try_find("tool-call-call-1").is_none(),
            "standalone approval must never fabricate a TimelineItem::Tool card"
        );
        assert_eq!(
            window.find("composer-submit").label(),
            Some("Queue"),
            "blocking standalone approval must switch Composer primary action to Queue"
        );
        assert_ne!(
            window
                .find("approval-allow-standalone-ev-standalone-1")
                .disabled(),
            Some(true)
        );
        assert_ne!(
            window
                .find("approval-reject-standalone-ev-standalone-1")
                .disabled(),
            Some(true)
        );

        window.click("approval-allow-standalone-ev-standalone-1", cx);
        window.click("approval-reject-standalone-ev-standalone-1", cx);
    });
    settle(&mut cx);

    assert_eq!(
        *intents.borrow(),
        vec![
            SessionIntent::StandaloneApproval {
                session: session("one"),
                approval_id: "ev-standalone-1".to_owned(),
                decision: ApprovalDecision::AllowOnce,
                generation: 3,
            },
            SessionIntent::StandaloneApproval {
                session: session("one"),
                approval_id: "ev-standalone-1".to_owned(),
                decision: ApprovalDecision::Reject,
                generation: 3,
            },
        ]
    );
    intents.borrow_mut().clear();

    // Submitting disables Allow once / Reject and shows honest Submitting… feedback.
    let mut submitting = pending.clone();
    submitting.state = StandaloneApprovalState::Submitting {
        decision: ApprovalDecision::AllowOnce,
    };
    submitting.last_error = None;
    replace(&mut cx, &view, standalone_preview(submitting));
    cx.update(|window, cx| {
        assert_eq!(
            window
                .find("approval-allow-standalone-ev-standalone-1")
                .disabled(),
            Some(true)
        );
        assert_eq!(
            window
                .find("approval-reject-standalone-ev-standalone-1")
                .disabled(),
            Some(true)
        );
        let notice = label_text_in(window, "approval-unavailable-standalone-ev-standalone-1")
            .expect("submitting notice");
        assert!(
            notice.contains("Submitting…"),
            "expected honest Submitting… feedback, got: {notice}"
        );
        window.click("approval-allow-standalone-ev-standalone-1", cx);
        window.click("approval-reject-standalone-ev-standalone-1", cx);
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());

    // Generation mismatch fails closed even if state is still Pending.
    let mut mismatched = standalone_preview(pending);
    mismatched.sessions[0].generation = 4;
    replace(&mut cx, &view, mismatched);
    cx.update(|window, cx| {
        assert_eq!(
            window
                .find("approval-allow-standalone-ev-standalone-1")
                .disabled(),
            Some(true)
        );
        assert_eq!(
            window
                .find("approval-reject-standalone-ev-standalone-1")
                .disabled(),
            Some(true)
        );
        window.click("approval-allow-standalone-ev-standalone-1", cx);
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
}

#[gpui_kit::test]
fn standalone_approval_unanswerable_states_disable_answering_show_reason_and_dismiss(
    cx: &mut TestAppContext,
) {
    let cases = [
        (
            "ev-offline",
            UnanswerableApprovalReason::Offline,
            ConnectionState::Offline,
            "Offline",
            "offline",
        ),
        (
            "ev-cancelled",
            UnanswerableApprovalReason::Cancelled,
            ConnectionState::Online,
            "Cancelled",
            "cancelled",
        ),
        (
            "audit:ev-stale",
            UnanswerableApprovalReason::Stale,
            ConnectionState::Online,
            "Stale",
            "expired",
        ),
        (
            "ev-capacity",
            UnanswerableApprovalReason::CapacityExceeded,
            ConnectionState::Online,
            "Capacity limit",
            "Too many pending approvals",
        ),
    ];

    for (approval_id, reason, connection, expected_badge, expected_notice_fragment) in cases {
        let approval = standalone_approval_projection(
            approval_id,
            if reason == UnanswerableApprovalReason::Stale {
                0
            } else {
                2
            },
            "bash",
            Some("Run deployment check"),
            StandaloneApprovalState::Unanswerable { reason },
            None,
        );
        let mut proj = standalone_preview(approval);
        proj.sessions[0].connection = connection;
        let (handle, _view, intents) = open_preview(cx, proj);
        let mut cx = visual(handle, cx);
        settle(&mut cx);

        let dock_id = format!("approval-dock-standalone-{approval_id}");
        let badge_id = format!("approval-badge-standalone-{approval_id}");
        let notice_id = format!("approval-unavailable-standalone-{approval_id}");
        let allow_id = format!("approval-allow-standalone-{approval_id}");
        let reject_id = format!("approval-reject-standalone-{approval_id}");
        let dismiss_id = format!("approval-dismiss-standalone-{approval_id}");

        cx.update(|window, _| {
            assert!(window.find(dock_id.clone()).visible());
            assert_eq!(
                label_text_in(window, badge_id.clone()).as_deref(),
                Some(expected_badge)
            );
            let notice = label_text_in(window, notice_id.clone()).expect("unanswerable notice");
            assert!(
                notice.contains(expected_notice_fragment),
                "{reason:?}: expected notice containing {expected_notice_fragment:?}, got {notice:?}"
            );
            assert!(
                !test_support::texts(window)
                    .iter()
                    .any(|item| item.text().contains("View tool call")),
                "{reason:?}: standalone dock must never render View tool call"
            );
            assert!(
                window.try_find(allow_id.clone()).is_none()
                    && window.try_find(reject_id.clone()).is_none(),
                "{reason:?}: unanswerable standalone approval must not offer Allow once / Reject"
            );
            assert_ne!(window.find(dismiss_id.clone()).disabled(), Some(true));
        });
        assert!(
            intents.borrow().is_empty(),
            "{reason:?}: rendering unanswerable dock must not dispatch intents"
        );

        cx.update(|window, cx| window.click(dismiss_id.clone(), cx));
        settle(&mut cx);
        assert_eq!(
            *intents.borrow(),
            vec![SessionIntent::DismissStandaloneApproval {
                session: session("one"),
                approval_id: approval_id.to_owned(),
            }]
        );
        cx.update(|window, _| {
            assert!(
                window.try_find(dock_id.clone()).is_none(),
                "{reason:?}: Dismiss must clear the standalone approval dock"
            );
        });
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn standalone_approval_arrival_does_not_steal_focus_and_disappearance_restores_composer(
    cx: &mut TestAppContext,
) {
    let mut base = preview();
    Rc::make_mut(&mut base.sessions[0].items).retain(|item| !matches!(item, TimelineItem::Tool(_)));

    let (handle, view, _) = open_preview(cx, base.clone());
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    set_draft(&mut cx, &view, "keep typing draft", 2..7);
    let draft_input = input(&view, &cx);
    let input_focus = view.read_with(&cx, |view, cx| {
        view.composer
            .as_ref()
            .expect("Composer")
            .read(cx)
            .input_focus(cx)
    });
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
    });

    // Asynchronous arrival of a standalone approval must NOT steal focus (STA-06).
    let pending = standalone_approval_projection(
        "ev-focus-1",
        1,
        "bash",
        Some("Verify focus non-stealing"),
        StandaloneApprovalState::Pending,
        None,
    );
    replace(&mut cx, &view, standalone_preview(pending));
    cx.update(|window, _| {
        assert!(window.find("approval-dock-standalone-ev-focus-1").visible());
        assert!(
            input_focus.is_focused(window),
            "asynchronous standalone approval must not steal focus from Composer"
        );
    });
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "keep typing draft"
    );
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.selected_range()),
        2..7
    );

    // Tab backwards into the standalone approval buttons and confirm logical region tracking.
    cx.update(|window, cx| {
        for _ in 0..8 {
            window.press("shift-tab", cx);
            if window
                .find("approval-allow-standalone-ev-focus-1")
                .focused()
                == Some(true)
                || window
                    .find("approval-reject-standalone-ev-focus-1")
                    .focused()
                    == Some(true)
            {
                break;
            }
        }
        assert!(
            window
                .find("approval-allow-standalone-ev-focus-1")
                .focused()
                == Some(true)
                || window
                    .find("approval-reject-standalone-ev-focus-1")
                    .focused()
                    == Some(true),
            "keyboard navigation must reach standalone approval buttons"
        );
    });
    settle(&mut cx);
    let saved = view.read_with(&cx, |view, _| {
        view.controller.as_ref().unwrap().navigation.focus().clone()
    });
    assert_eq!(saved.region, Region::Approval);
    assert_eq!(saved.item_id.as_deref(), Some("standalone:ev-focus-1"));

    // Disappearing while focused must restore Composer input cleanly (no ToolSummary exists).
    replace(&mut cx, &view, base.clone());
    cx.update(|window, _| {
        assert!(
            window
                .try_find("approval-dock-standalone-ev-focus-1")
                .is_none()
        );
        assert!(
            input_focus.is_focused(window),
            "disappearing standalone approval must fall back cleanly to Composer input"
        );
    });

    // Dismissing a focused Stale standalone approval via keyboard-reached Dismiss also restores Composer.
    let stale = standalone_approval_projection(
        "audit:ev-focus-stale",
        0,
        "bash",
        Some("From prior session history"),
        StandaloneApprovalState::Unanswerable {
            reason: UnanswerableApprovalReason::Stale,
        },
        None,
    );
    replace(&mut cx, &view, standalone_preview(stale));
    cx.update(|window, cx| {
        for _ in 0..8 {
            window.press("shift-tab", cx);
            if window
                .find("approval-dismiss-standalone-audit:ev-focus-stale")
                .focused()
                == Some(true)
            {
                break;
            }
        }
        assert_eq!(
            window
                .find("approval-dismiss-standalone-audit:ev-focus-stale")
                .focused(),
            Some(true),
            "keyboard navigation must reach Dismiss button on unanswerable standalone approval"
        );
        window.click("approval-dismiss-standalone-audit:ev-focus-stale", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window
                .try_find("approval-dock-standalone-audit:ev-focus-stale")
                .is_none()
        );
        assert!(
            input_focus.is_focused(window),
            "dismissing focused standalone approval must restore Composer input focus"
        );
    });
}

fn sample_slash_commands() -> Rc<Vec<CommandDescriptor>> {
    use metis::client::CommandInputDescriptor;

    Rc::new(vec![
        CommandDescriptor {
            definition_id: Some("builtin:compact".to_owned()),
            name: "compact".to_owned(),
            description: "Compact conversation history into a summary".to_owned(),
            input: None,
        },
        CommandDescriptor {
            definition_id: Some("builtin:permission".to_owned()),
            name: "permission".to_owned(),
            description: "Inspect or switch the session permission preset".to_owned(),
            input: Some(CommandInputDescriptor {
                hint: "<preset>".to_owned(),
                attachments: false,
            }),
        },
        CommandDescriptor {
            definition_id: Some("builtin:clear".to_owned()),
            name: "clear".to_owned(),
            description: "Start fresh\n\twith an empty workspace context and very long trailing description text that must be bounded cleanly".to_owned(),
            input: None,
        },
        CommandDescriptor {
            definition_id: None,
            name: "status".to_owned(),
            description: "Show session diagnostics".to_owned(),
            input: Some(CommandInputDescriptor {
                hint: "<section\nname>".to_owned(),
                attachments: false,
            }),
        },
    ])
}

fn preview_with_slash_commands(commands: SessionCommandState) -> WorkbenchProjection {
    let mut projection = preview();
    projection.sessions[0].commands = commands;
    projection
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn slash_command_popover_discovery_filtering_navigation_tab_click_and_escape(
    cx: &mut TestAppContext,
) {
    let initial = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Ready(sample_slash_commands()),
        in_flight: Vec::new(),
    });
    let (handle, view, intents) = open_preview_at(cx, initial, 1440., 900.);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let key = session("one");
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let input_focus = composer.read_with(&cx, super::composer::Composer::input_focus);
    let draft_input = input(&view, &cx);

    // 1. Typing `/` opens the popover while keeping focus strictly inside the Composer input.
    set_draft(&mut cx, &view, "/", 1..1);
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
        assert!(window.find("composer-command-popover").visible());
        assert!(window.find("composer-command-item:compact").visible());
        assert!(window.find("composer-command-item:permission").visible());
        assert!(window.find("composer-command-item:clear").visible());
        assert!(window.find("composer-command-item:status").visible());
        let perm_node = window.find("composer-command-item:permission");
        let perm_label = perm_node.label().expect("permission accessible label");
        assert!(perm_label.contains("/permission"));
        assert!(perm_label.contains("<preset>"));
        let clear_node = window.find("composer-command-item:clear");
        let clear_label = clear_node.label().expect("clear accessible label");
        assert!(!clear_label.contains('\n') && !clear_label.contains('\t'));
        let status_node = window.find("composer-command-item:status");
        let status_label = status_node.label().expect("status accessible label");
        assert!(!status_label.contains('\n'));
    });
    assert_eq!(
        composer.read_with(&cx, super::composer::Composer::slash_selected_command_name),
        Some("compact".to_owned()),
        "first command should be highlighted initially"
    );

    // 2. Down / Up cycle selection deterministically without stealing focus or mutating draft.
    cx.update(|window, cx| window.press("down", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
    });
    assert_eq!(
        composer.read_with(&cx, super::composer::Composer::slash_selected_command_name),
        Some("permission".to_owned())
    );
    cx.update(|window, cx| {
        window.press("up", cx);
        window.press("up", cx);
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
    });
    assert_eq!(
        composer.read_with(&cx, super::composer::Composer::slash_selected_command_name),
        Some("status".to_owned()),
        "Up from first row must wrap to last row"
    );
    assert_eq!(draft_input.read_with(&cx, |input, _| input.value()), "/");

    // 3. Filtering `/pe` narrows to `permission`; Tab inserts `/permission ` and closes popover.
    set_draft(&mut cx, &view, "/pe", 3..3);
    cx.update(|window, _| {
        assert!(window.find("composer-command-popover").visible());
        assert!(
            window
                .try_find("composer-command-item:permission")
                .is_some()
        );
        assert!(window.try_find("composer-command-item:compact").is_none());
    });
    cx.update(|window, cx| window.press("tab", cx));
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "/permission "
    );
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
        assert!(
            window.try_find("composer-command-popover").is_none(),
            "trailing space after command name must close the popover"
        );
    });

    // 4. Incomplete prefix `/co`: Enter completes `/compact` (no trailing space) instead of sending `/co`.
    set_draft(&mut cx, &view, "/co", 3..3);
    cx.update(|window, cx| window.press("enter", cx));
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "/compact"
    );
    assert!(
        intents.borrow().is_empty(),
        "Enter on incomplete `/co` must complete rather than submit `/co`"
    );
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
        assert!(window.try_find("composer-command-popover").is_none());
    });

    // Pressing Enter again on exact `/compact` submits ExecuteSlashCommand.
    cx.update(|window, cx| window.press("enter", cx));
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::ExecuteSlashCommand {
            session: key,
            line: "/compact".to_owned(),
            attachments: Vec::new(),
        }]
    );
    intents.borrow_mut().clear();

    // 5. Clicking a row inserts `/permission ` and keeps focus in Composer input.
    set_draft(&mut cx, &view, "/", 1..1);
    cx.update(|window, cx| window.click("composer-command-item:permission", cx));
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "/permission "
    );
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
        assert!(window.try_find("composer-command-popover").is_none());
    });

    // 6. Escape dismisses the popover without clearing draft or closing an open ReviewRail.
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_some()));
    set_draft(&mut cx, &view, "/cl", 3..3);
    cx.update(|window, _| {
        assert!(window.find("composer-command-popover").visible());
    });
    cx.update(|window, cx| window.press("escape", cx));
    settle(&mut cx);
    assert_eq!(draft_input.read_with(&cx, |input, _| input.value()), "/cl");
    assert!(
        view.read_with(&cx, |view, _| view.review_rail.is_some()),
        "Escape dismissing slash popover must not propagate to close ReviewRail"
    );
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
        assert!(window.try_find("composer-command-popover").is_none());
    });

    // Second Escape (popover now closed) propagates to close ReviewRail while keeping draft focused.
    cx.update(|window, cx| window.press("escape", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_none()));
    cx.update(|window, _| assert!(input_focus.is_focused(window)));
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn slash_command_submit_independent_of_model_selection_and_draft_settlement(
    cx: &mut TestAppContext,
) {
    let mut initial = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Ready(sample_slash_commands()),
        in_flight: Vec::new(),
    });
    // Explicitly remove ALL models and clear model selection.
    initial.sessions[0].models = Rc::new(Vec::new());
    initial.sessions[0].initial_selection = None;

    let (handle, view, intents) = open_preview(cx, initial);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let key = session("one");
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let draft_input = input(&view, &cx);
    let input_focus = composer.read_with(&cx, super::composer::Composer::input_focus);

    // 1. Regular prompt is disabled when no model is selected.
    set_draft(&mut cx, &view, "normal prompt without model", 0..0);
    cx.update(|window, _| {
        assert_eq!(window.find("composer-submit").label(), Some("Send"));
        assert_eq!(window.find("composer-submit").disabled(), Some(true));
    });

    // 2. Slash command IS enabled without any model selected and routes to ExecuteSlashCommand.
    set_draft(&mut cx, &view, "/compact", 8..8);
    cx.update(|window, cx| {
        assert_eq!(window.find("composer-submit").label(), Some("Run command"));
        assert_ne!(window.find("composer-submit").disabled(), Some(true));
        window.click("composer-submit", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::ExecuteSlashCommand {
            session: key.clone(),
            line: "/compact".to_owned(),
            attachments: Vec::new(),
        }]
    );
    // Draft stays intact until Host confirms settlement.
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "/compact"
    );

    // 3. MatchedSuccess clears unmodified draft without stealing focus.
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.deliver_slash_command_completion(
                &key,
                CommandCompletion {
                    request_id: 1,
                    line: "/compact".to_owned(),
                    outcome: CommandOutcome::MatchedSuccess {
                        command_id: "cmd-1".to_owned(),
                        text: Some("Compacted 3 turns".to_owned()),
                        source_event_seq: Some(10),
                    },
                },
                window,
                cx,
            );
        });
    });
    settle(&mut cx);
    assert_eq!(draft_input.read_with(&cx, |input, _| input.value()), "");
    assert_eq!(
        composer.read_with(&cx, |c, _| c.slash_feedback().map(str::to_owned)),
        None
    );
    intents.borrow_mut().clear();

    // 4. Editing draft mid-flight prevents MatchedSuccess from clobbering the new draft.
    set_draft(&mut cx, &view, "/compact", 8..8);
    cx.update(|window, cx| window.press("enter", cx));
    settle(&mut cx);
    set_draft(&mut cx, &view, "new user draft mid-flight", 0..0);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.deliver_slash_command_completion(
                &key,
                CommandCompletion {
                    request_id: 2,
                    line: "/compact".to_owned(),
                    outcome: CommandOutcome::MatchedSuccess {
                        command_id: "cmd-2".to_owned(),
                        text: None,
                        source_event_seq: None,
                    },
                },
                window,
                cx,
            );
        });
    });
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "new user draft mid-flight"
    );
    intents.borrow_mut().clear();

    // 5. Unknown slash command routes to ExecuteSlashCommand (NEVER SessionIntent::Send),
    //    and non-success outcomes preserve draft + render inline feedback.
    let failure_cases = [
        (
            "/unknown-cmd",
            CommandOutcome::NotMatched,
            "Unknown command. Type / to see available commands.",
        ),
        (
            "/permission invalid",
            CommandOutcome::MatchedError {
                command_id: "cmd-err".to_owned(),
                text: "Unknown permission preset: invalid".to_owned(),
            },
            "Unknown permission preset: invalid",
        ),
        ("/compact", CommandOutcome::Cancelled, "Command cancelled."),
        (
            "/compact",
            CommandOutcome::TransportError("host socket closed".to_owned()),
            "Could not run command: host socket closed",
        ),
    ];

    for (index, (line, outcome, expected_feedback)) in failure_cases.into_iter().enumerate() {
        intents.borrow_mut().clear();
        set_draft(&mut cx, &view, line, line.len()..line.len());
        cx.update(|window, cx| window.press("enter", cx));
        settle(&mut cx);
        assert_eq!(
            intents.borrow().as_slice(),
            &[SessionIntent::ExecuteSlashCommand {
                session: key.clone(),
                line: line.to_owned(),
                attachments: Vec::new(),
            }],
            "slash line {line:?} must route to ExecuteSlashCommand, never SessionIntent::Send"
        );
        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.deliver_slash_command_completion(
                    &key,
                    CommandCompletion {
                        request_id: 10 + index as u64,
                        line: line.to_owned(),
                        outcome,
                    },
                    window,
                    cx,
                );
            });
        });
        settle(&mut cx);
        assert_eq!(
            draft_input.read_with(&cx, |input, _| input.value()),
            line,
            "draft must be preserved on non-success settlement for {line:?}"
        );
        assert_eq!(
            composer.read_with(&cx, |c, _| c.slash_feedback().map(str::to_owned)),
            Some(expected_feedback.to_owned())
        );
        cx.update(|window, _| {
            assert!(window.find("composer-slash-feedback").visible());
        });
    }

    // 6. High-risk `/permission danger-full-access` opens confirmation Dialog;
    //    Cancel preserves draft & restores Composer focus; Confirm clears unmodified draft.
    intents.borrow_mut().clear();
    set_draft(
        &mut cx,
        &view,
        "/permission danger-full-access",
        "/permission danger-full-access".len().."/permission danger-full-access".len(),
    );
    cx.update(|window, cx| window.press("enter", cx));
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "/permission danger-full-access"
    );
    cx.update(|window, cx| {
        assert!(window.has_active_dialog(cx));
        window.click("permission-confirm-cancel", cx);
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "/permission danger-full-access"
    );
    cx.update(|window, cx| {
        assert!(!window.has_active_dialog(cx));
        assert!(input_focus.is_focused(window));
    });

    // Re-submit and confirm the Dialog -> dispatches permission switch and clears draft.
    cx.update(|window, cx| window.press("enter", cx));
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.has_active_dialog(cx));
        window.click("permission-confirm-ack", cx);
        window.render_frame(cx);
        window.click("permission-confirm-submit", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::SelectPermissionPreset {
            session: key,
            generation: 1,
            preset: "danger-full-access".to_owned(),
        }]
    );
    assert_eq!(draft_input.read_with(&cx, |input, _| input.value()), "");
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn slash_command_popover_all_states_and_in_flight_cancel(cx: &mut TestAppContext) {
    let key = session("one");
    let commands = sample_slash_commands();

    // 1. Loading (no cache) renders honest loading status row.
    let loading_proj = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Loading { cached: None },
        in_flight: Vec::new(),
    });
    let (handle, view, intents) = open_preview(cx, loading_proj);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);
    set_draft(&mut cx, &view, "/", 1..1);
    cx.update(|window, _| {
        assert!(window.find("composer-command-popover-loading").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|item| item.text() == "Loading commands…")
        );
    });

    // 2. Loading with cached descriptors keeps cached commands visible without flicker.
    let loading_cached = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Loading {
            cached: Some(Rc::clone(&commands)),
        },
        in_flight: Vec::new(),
    });
    replace(&mut cx, &view, loading_cached);
    cx.update(|window, _| {
        assert!(
            window
                .try_find("composer-command-popover-loading")
                .is_none()
        );
        assert!(window.find("composer-command-item:compact").visible());
    });

    // 3. Ready with EmptyMatch renders "No matching commands".
    let ready_proj = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Ready(Rc::clone(&commands)),
        in_flight: Vec::new(),
    });
    replace(&mut cx, &view, ready_proj);
    set_draft(&mut cx, &view, "/zzz", 4..4);
    cx.update(|window, _| {
        assert!(window.find("composer-command-popover-empty").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|item| item.text() == "No matching commands")
        );
    });

    // 4. Failed without cache renders bounded error + Retry button dispatching RefreshSlashCommands.
    let failed_no_cache = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Failed {
            message: "commands/list timed out".to_owned(),
            cached: None,
        },
        in_flight: Vec::new(),
    });
    replace(&mut cx, &view, failed_no_cache);
    set_draft(&mut cx, &view, "/", 1..1);
    cx.update(|window, cx| {
        assert!(window.find("composer-command-popover-error").visible());
        assert!(window.find("composer-command-popover-retry").visible());
        window.click("composer-command-popover-retry", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::RefreshSlashCommands {
            session: key.clone(),
        }]
    );
    intents.borrow_mut().clear();

    // 5. Failed with cache preserves cached rows AND renders inline retry footer.
    let failed_cached = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Failed {
            message: "refresh failed".to_owned(),
            cached: Some(Rc::clone(&commands)),
        },
        in_flight: Vec::new(),
    });
    replace(&mut cx, &view, failed_cached);
    cx.update(|window, _| {
        assert!(window.find("composer-command-item:compact").visible());
        assert!(window.find("composer-command-popover-error").visible());
        assert!(window.find("composer-command-popover-retry").visible());
    });

    // 6. Unsupported silently hides the popover and does not intercept Escape.
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_some()));
    let unsupported = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Unsupported,
        in_flight: Vec::new(),
    });
    replace(&mut cx, &view, unsupported);
    set_draft(&mut cx, &view, "/", 1..1);
    cx.update(|window, _| {
        assert!(
            window.try_find("composer-command-popover").is_none(),
            "Unsupported catalog must silently hide the completion popover"
        );
        assert!(
            window
                .try_find("composer-command-popover-unsupported")
                .is_none(),
            "Unsupported catalog must not render an unsupported popover row"
        );
    });
    cx.update(|window, cx| window.press("escape", cx));
    settle(&mut cx);
    assert!(
        view.read_with(&cx, |view, _| view.review_rail.is_none()),
        "Escape must not be intercepted when the slash popover is silently hidden"
    );
    intents.borrow_mut().clear();

    // 7. Offline shows offline notice, disables click execution & submit, and preserves draft on Enter.
    let mut offline = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Ready(Rc::clone(&commands)),
        in_flight: Vec::new(),
    });
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    set_draft(&mut cx, &view, "/compact", 8..8);
    cx.update(|window, cx| {
        assert!(window.find("composer-command-popover-offline").visible());
        assert_eq!(
            window.find("composer-command-item:compact").disabled(),
            Some(true)
        );
        assert_eq!(window.find("composer-submit").disabled(), Some(true));
        window.click("composer-command-item:compact", cx);
        window.press("enter", cx);
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "/compact"
    );

    // 8. In-flight command renders status row + Cancel button dispatching CancelSlashCommand
    //    and blocks duplicate submission of the identical command line.
    let in_flight = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Ready(commands),
        in_flight: vec![(42, "/compact".to_owned())],
    });
    replace(&mut cx, &view, in_flight);
    set_draft(&mut cx, &view, "/compact", 8..8);
    cx.update(|window, cx| {
        assert!(window.find("composer-command-running:42").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|item| item.text() == "Running /compact…")
        );
        let cancel = window.find("composer-command-cancel:42");
        assert!(cancel.visible());
        let bounds = cancel.bounds();
        assert!(
            bounds.size.width >= px(24.) && bounds.size.height >= px(24.),
            "Cancel command button below 24x24 hit target: {bounds:?}"
        );
        assert_eq!(
            window.find("composer-submit").disabled(),
            Some(true),
            "identical in-flight command must block duplicate submit"
        );
        window.click("composer-command-cancel:42", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::CancelSlashCommand {
            session: key,
            request_id: 42,
        }]
    );
}

#[gpui_kit::test]
fn slash_command_risky_permission_fails_closed_when_catalog_unready_and_intercepts_auto(
    cx: &mut TestAppContext,
) {
    let key = session("one");

    // 1. Permission catalog `Loading` must fail closed for `/permission danger-full-access`
    //    and NEVER fall through to `SessionIntent::ExecuteSlashCommand`.
    let mut loading_proj = preview();
    loading_proj.sessions[0].permission.catalog = PermissionCatalogState::Loading;
    let (handle, view, intents) = open_preview(cx, loading_proj);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let loading_result = cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.dispatch_slash_command(
                &key,
                "/permission danger-full-access".to_owned(),
                None,
                window,
                cx,
            )
        })
    });
    assert_eq!(loading_result, EffectResult::Unavailable);
    assert!(
        intents.borrow().is_empty(),
        "risky /permission must never fall through to ExecuteSlashCommand while catalog is Loading"
    );
    view.read_with(&cx, |view, _| {
        assert!(view.pending_permission_confirmation().is_none());
    });

    // 2. Permission catalog `Failed` must also fail closed for risky `/permission` commands.
    let mut failed_proj = preview();
    failed_proj.sessions[0].permission.catalog =
        PermissionCatalogState::Failed("catalog unavailable".to_owned());
    replace(&mut cx, &view, failed_proj);
    let failed_result = cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.dispatch_slash_command(
                &key,
                "/permission danger-full-access".to_owned(),
                None,
                window,
                cx,
            )
        })
    });
    assert_eq!(failed_result, EffectResult::Unavailable);
    assert!(
        intents.borrow().is_empty(),
        "risky /permission must never fall through to ExecuteSlashCommand when catalog Failed"
    );

    // 3. `/permission auto` when `auto` is absent from Ready catalog also fails closed.
    let no_auto_proj = preview();
    replace(&mut cx, &view, no_auto_proj);
    let absent_auto_result = cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.dispatch_slash_command(&key, "/permission auto".to_owned(), None, window, cx)
        })
    });
    assert_eq!(absent_auto_result, EffectResult::Unavailable);
    assert!(intents.borrow().is_empty());

    // 4. `/permission auto` when `auto` IS selectable in Ready catalog opens the high-risk
    //    confirmation Dialog instead of dispatching `ExecuteSlashCommand`.
    replace(&mut cx, &view, permission_preview_with_auto());

    let auto_result = cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.dispatch_slash_command(&key, "/permission auto".to_owned(), None, window, cx)
        })
    });
    assert_eq!(auto_result, EffectResult::Recorded);
    assert!(
        intents.borrow().is_empty(),
        "/permission auto must open confirmation Dialog instead of dispatching ExecuteSlashCommand"
    );
    view.read_with(&cx, |view, _| {
        let pending = view
            .pending_permission_confirmation()
            .expect("high-risk confirmation dialog pending for /permission auto");
        assert_eq!(pending.preset, metis::client::PERMISSION_PRESET_AUTO);
    });
}

#[gpui_kit::test]
fn slash_command_enter_prefers_highlighted_item_over_other_exact_match(cx: &mut TestAppContext) {
    let commands = Rc::new(vec![
        CommandDescriptor {
            definition_id: Some("builtin:help".to_owned()),
            name: "help".to_owned(),
            description: "Show summary help".to_owned(),
            input: None,
        },
        CommandDescriptor {
            definition_id: Some("builtin:help-all".to_owned()),
            name: "help-all".to_owned(),
            description: "Show full command reference".to_owned(),
            input: None,
        },
    ]);
    let initial = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Ready(commands),
        in_flight: Vec::new(),
    });
    let (handle, view, intents) = open_preview_at(cx, initial, 1440., 900.);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let draft_input = input(&view, &cx);
    // Type `/help` (exact match for `help`, prefix match for `help-all`),
    // then move highlight to `help-all` and press Enter -> must complete `/help-all`,
    // NOT submit `/help`.
    set_draft(&mut cx, &view, "/help", 5..5);
    cx.update(|window, cx| {
        window.press("down", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        window.press("enter", cx);
    });
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "/help-all"
    );
    assert!(
        intents.borrow().is_empty(),
        "Enter must complete the highlighted `help-all` instead of submitting `/help`"
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn slash_command_timeline_renders_running_success_collapsible_and_error_states(
    cx: &mut TestAppContext,
) {
    let mut projection = preview();
    let session = &mut projection.sessions[0];
    session.active_turn = None;
    session.items = Rc::new(vec![
        TimelineItem::User {
            id: "u-1".to_owned(),
            text: "First turn prompt".into(),
            attachments: Vec::new(),
        },
        TimelineItem::Model {
            id: "m-1".to_owned(),
            markdown: "First turn reply.".into(),
        },
        TimelineItem::Command(CommandProjection {
            command_id: "cmd-run".to_owned(),
            name: "compact".to_owned(),
            args: None,
            status: CommandStatus::Running,
            source_event_seq: None,
            anchor_seq: 10,
        }),
        TimelineItem::Command(CommandProjection {
            command_id: "cmd-empty".to_owned(),
            name: "clear".to_owned(),
            args: None,
            status: CommandStatus::Success { text: None },
            source_event_seq: None,
            anchor_seq: 11,
        }),
        TimelineItem::Command(CommandProjection {
            command_id: "cmd-short".to_owned(),
            name: "permission".to_owned(),
            args: None,
            status: CommandStatus::Success {
                text: Some("Current permission: workspace-write".into()),
            },
            source_event_seq: None,
            anchor_seq: 12,
        }),
        TimelineItem::Command(CommandProjection {
            command_id: "cmd-long".to_owned(),
            name: "status".to_owned(),
            args: Some("--verbose".to_owned()),
            status: CommandStatus::Success {
                text: Some(
                    "Line 1: summary\nLine 2: details\nLine 3: stats\nLine 4: hidden-until-expanded\nLine 5: tail-marker"
                        .into(),
                ),
            },
            source_event_seq: None,
            anchor_seq: 13,
        }),
        TimelineItem::Command(CommandProjection {
            command_id: "cmd-err".to_owned(),
            name: "permission".to_owned(),
            args: Some("invalid-preset".to_owned()),
            status: CommandStatus::Error {
                text: "Unknown preset \"invalid-preset\".\nAvailable: read-only, workspace-write.\nCheck host catalog.\nExtra error detail line 4."
                    .into(),
            },
            source_event_seq: None,
            anchor_seq: 14,
        }),
        TimelineItem::User {
            id: "u-2".to_owned(),
            text: "Second turn prompt".into(),
            attachments: Vec::new(),
        },
        TimelineItem::Model {
            id: "m-2".to_owned(),
            markdown: "Second turn reply.".into(),
        },
    ]);
    session.turns = Rc::new(vec![
        TurnSpan {
            number: 1,
            start: 0,
            len: 2,
        },
        TurnSpan {
            number: 2,
            start: 7,
            len: 2,
        },
    ]);

    let (handle, view, _) = open_preview_at(cx, projection, 1440., 1200.);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let input_focus = composer.read_with(&cx, super::composer::Composer::input_focus);
    cx.update(|window, cx| window.focus(&input_focus, cx));
    settle(&mut cx);

    cx.update(|window, cx| {
        // Interleaved outside conversation TurnSpan without fabricating ToolCall or ActiveTurn cards.
        assert!(window.try_find("session-active-turn").is_none());
        for cmd_id in ["cmd-run", "cmd-empty", "cmd-short", "cmd-long", "cmd-err"] {
            assert!(
                window.try_find(format!("tool-call-{cmd_id}")).is_none(),
                "command {cmd_id} must never fabricate a ToolCall card"
            );
            assert!(window.find(format!("command-item-{cmd_id}")).visible());
        }
        let u1_bounds = window.find("user-message-u-1").bounds();
        let run_bounds = window.find("command-item-cmd-run").bounds();
        let err_bounds = window.find("command-item-cmd-err").bounds();
        let turn2_bounds = window.find("turn-header-2").bounds();
        assert!(run_bounds.top() >= u1_bounds.bottom() - px(1.));
        assert!(err_bounds.bottom() <= turn2_bounds.top() + px(1.));

        // 1. Running state: header + spinner/Running status, no output box or toggle.
        assert!(
            texts_within(window, "command-line-cmd-run")
                .iter()
                .any(|t| t == "/compact")
        );
        assert!(
            texts_within(window, "command-status-cmd-run")
                .iter()
                .any(|t| t == "Running…")
        );
        assert!(window.try_find("command-output-cmd-run").is_none());
        assert!(window.try_find("command-toggle-cmd-run").is_none());

        // 2. Empty Success state: compact single-line completion strip, no empty body box.
        assert!(
            texts_within(window, "command-line-cmd-empty")
                .iter()
                .any(|t| t == "/clear")
        );
        assert!(
            texts_within(window, "command-status-cmd-empty")
                .iter()
                .any(|t| t == "Done")
        );
        assert!(window.try_find("command-output-cmd-empty").is_none());
        assert!(window.try_find("command-toggle-cmd-empty").is_none());

        // 3. Short Success state: concise output inline below header, no toggle needed.
        assert!(
            texts_within(window, "command-line-cmd-short")
                .iter()
                .any(|t| t == "/permission")
        );
        assert!(
            texts_within(window, "command-status-cmd-short")
                .iter()
                .any(|t| t == "Done")
        );
        assert!(
            texts_within(window, "command-output-cmd-short")
                .iter()
                .any(|t| t == "Current permission: workspace-write")
        );
        assert!(window.try_find("command-toggle-cmd-short").is_none());

        // 4. Long multiline Success state: initially collapsed to 3-line preview with Show output.
        assert!(
            texts_within(window, "command-line-cmd-long")
                .iter()
                .any(|t| t == "/status --verbose")
        );
        assert!(
            texts_within(window, "command-status-cmd-long")
                .iter()
                .any(|t| t == "Done")
        );
        let collapsed_output = texts_within(window, "command-output-cmd-long").join("\n");
        assert!(collapsed_output.contains("Line 1: summary"));
        assert!(collapsed_output.contains("Line 3: stats"));
        assert!(!collapsed_output.contains("hidden-until-expanded"));
        let toggle = window.find("command-toggle-cmd-long");
        assert_eq!(toggle.label(), Some("Show output"));
        let toggle_bounds = toggle.bounds();
        assert!(
            toggle_bounds.size.width >= px(24.) && toggle_bounds.size.height >= px(24.),
            "Show output toggle below 24x24 hit target: {toggle_bounds:?}"
        );

        // 5. Error state: clear Failed status + error output expanded by default with Hide output toggle.
        assert!(
            texts_within(window, "command-line-cmd-err")
                .iter()
                .any(|t| t == "/permission invalid-preset")
        );
        assert!(
            texts_within(window, "command-status-cmd-err")
                .iter()
                .any(|t| t == "Failed")
        );
        let err_output = texts_within(window, "command-output-cmd-err").join("\n");
        assert!(err_output.contains("Unknown preset \"invalid-preset\"."));
        assert!(err_output.contains("Extra error detail line 4."));
        let err_toggle = window.find("command-toggle-cmd-err");
        assert_eq!(err_toggle.label(), Some("Hide output"));

        // Click Show output on long Success command.
        window.click("command-toggle-cmd-long", cx);
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        assert!(
            input_focus.is_focused(window),
            "expanding command output must not steal focus from Composer"
        );
        let expanded_output = texts_within(window, "command-output-cmd-long").join("\n");
        assert!(expanded_output.contains("hidden-until-expanded"));
        assert!(expanded_output.contains("Line 5: tail-marker"));
        assert_eq!(
            window.find("command-toggle-cmd-long").label(),
            Some("Hide output")
        );

        // Collapse long Success command back to preview, and collapse Error command too.
        window.click("command-toggle-cmd-long", cx);
        window.click("command-toggle-cmd-err", cx);
    });
    settle(&mut cx);

    cx.update(|window, _| {
        assert!(
            input_focus.is_focused(window),
            "collapsing command output must not steal focus from Composer"
        );
        let recollapsed_output = texts_within(window, "command-output-cmd-long").join("\n");
        assert!(!recollapsed_output.contains("hidden-until-expanded"));
        assert_eq!(
            window.find("command-toggle-cmd-long").label(),
            Some("Show output")
        );

        let collapsed_err = texts_within(window, "command-output-cmd-err").join("\n");
        assert!(!collapsed_err.contains("Extra error detail line 4."));
        assert_eq!(
            window.find("command-toggle-cmd-err").label(),
            Some("Show output")
        );
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn compaction_timeline_renders_all_states_summary_disclosure_and_older_backfill(
    cx: &mut TestAppContext,
) {
    let mut projection = preview();
    let session = &mut projection.sessions[0];
    session.active_turn = None;
    let initial_items = vec![
        TimelineItem::User {
            id: "u-pre-1".to_owned(),
            text: "Pre-compaction prompt stays visible".into(),
            attachments: Vec::new(),
        },
        TimelineItem::Model {
            id: "m-pre-1".to_owned(),
            markdown: "Pre-compaction reply stays readable above the divider.".into(),
        },
        TimelineItem::Compaction(CompactionProjection {
            compaction_id: "cmp-run-auto".to_owned(),
            source_command_id: None,
            is_manual: false,
            status: CompactionStatus::Running,
            summary: None,
            shadowed_item_count: None,
            shadowed_token_count: None,
            anchor_seq: 10,
        }),
        TimelineItem::Compaction(CompactionProjection {
            compaction_id: "cmp-done-manual".to_owned(),
            source_command_id: Some("cmd-compact-1".to_owned()),
            is_manual: true,
            status: CompactionStatus::Completed,
            summary: Some(
                "Compacted Turn 1 findings.\nRetained architecture invariants and test notes."
                    .into(),
            ),
            shadowed_item_count: Some(12),
            shadowed_token_count: Some(18_400),
            anchor_seq: 11,
        }),
        TimelineItem::Compaction(CompactionProjection {
            compaction_id: "cmp-split".to_owned(),
            source_command_id: None,
            is_manual: false,
            status: CompactionStatus::Completed,
            summary: None,
            shadowed_item_count: None,
            shadowed_token_count: None,
            anchor_seq: 12,
        }),
        TimelineItem::Compaction(CompactionProjection {
            compaction_id: "cmp-failed".to_owned(),
            source_command_id: Some("cmd-compact-err".to_owned()),
            is_manual: true,
            status: CompactionStatus::Failed {
                error: "Provider timed out while summarizing context.".to_owned(),
            },
            summary: None,
            shadowed_item_count: None,
            shadowed_token_count: None,
            anchor_seq: 13,
        }),
        TimelineItem::User {
            id: "u-post-1".to_owned(),
            text: "Post-compaction prompt".into(),
            attachments: Vec::new(),
        },
        TimelineItem::Model {
            id: "m-post-1".to_owned(),
            markdown: "Post-compaction reply.".into(),
        },
    ];
    session.items = Rc::new(initial_items);
    session.turns = Rc::new(vec![
        TurnSpan {
            number: 1,
            start: 0,
            len: 2,
        },
        TurnSpan {
            number: 2,
            start: 6,
            len: 2,
        },
    ]);

    let (handle, view, _) = open_preview_at(cx, projection.clone(), 1440., 1200.);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let input_focus = composer.read_with(&cx, super::composer::Composer::input_focus);
    cx.update(|window, cx| window.focus(&input_focus, cx));
    settle(&mut cx);

    cx.update(|window, cx| {
        // Pre-compaction messages stay fully visible above the compaction dividers.
        let pre_user_bounds = window.find("user-message-u-pre-1").bounds();
        let run_bounds = window.find("compaction-item-cmp-run-auto").bounds();
        let fail_bounds = window.find("compaction-item-cmp-failed").bounds();
        let turn2_bounds = window.find("turn-header-2").bounds();
        assert!(run_bounds.top() >= pre_user_bounds.bottom() - px(1.));
        assert!(fail_bounds.bottom() <= turn2_bounds.top() + px(1.));

        // Manual `/compact` merged node renders a single Compaction marker with zero duplicate
        // Command or ToolCall cards.
        assert!(window.try_find("command-item-cmd-compact-1").is_none());
        assert!(window.try_find("command-item-cmd-compact-err").is_none());
        for compaction_id in ["cmp-run-auto", "cmp-done-manual", "cmp-split", "cmp-failed"] {
            assert!(
                window
                    .try_find(format!("tool-call-{compaction_id}"))
                    .is_none()
            );
            assert!(
                window
                    .find(format!("compaction-item-{compaction_id}"))
                    .visible()
            );
        }

        // 1. Running state: spinner + non-blocking automatic label, no toggle/summary/hint.
        assert!(
            texts_within(window, "compaction-status-cmp-run-auto")
                .iter()
                .any(|t| t == "Compacting context… · Auto")
        );
        assert!(window.try_find("compaction-toggle-cmp-run-auto").is_none());
        assert!(window.try_find("compaction-summary-cmp-run-auto").is_none());
        assert!(window.try_find("compaction-hint-cmp-run-auto").is_none());

        // 2. Completed with summary (manual `/compact`): collapsed by default, metrics shown,
        //    toggle >= 24x24.
        assert!(
            texts_within(window, "compaction-status-cmp-done-manual")
                .iter()
                .any(|t| t == "Context compacted · /compact")
        );
        assert!(
            texts_within(window, "compaction-metrics-cmp-done-manual")
                .iter()
                .any(|t| t == "12 items · ~18.4k tokens")
        );
        assert!(
            window
                .try_find("compaction-summary-cmp-done-manual")
                .is_none()
        );
        let done_toggle = window.find("compaction-toggle-cmp-done-manual");
        assert_eq!(done_toggle.label(), Some("Show summary"));
        let done_toggle_bounds = done_toggle.bounds();
        assert!(
            done_toggle_bounds.size.width >= px(24.) && done_toggle_bounds.size.height >= px(24.),
            "Show summary toggle below 24x24 hit target: {done_toggle_bounds:?}"
        );

        // 3. Completed without summary (window-split): no toggle, no zero-padded metrics,
        //    honest earlier-history hint.
        assert!(
            texts_within(window, "compaction-status-cmp-split")
                .iter()
                .any(|t| t == "Context compacted · Auto")
        );
        assert!(window.try_find("compaction-toggle-cmp-split").is_none());
        assert!(window.try_find("compaction-summary-cmp-split").is_none());
        assert!(window.try_find("compaction-metrics-cmp-split").is_none());
        assert!(
            texts_within(window, "compaction-hint-cmp-split")
                .iter()
                .any(|t| t == "Summary in earlier history")
        );

        // 4. Failed state: warning icon + failure headline + bounded error text.
        assert!(
            texts_within(window, "compaction-status-cmp-failed")
                .iter()
                .any(|t| t == "Context compaction failed · /compact")
        );
        let error_text = texts_within(window, "compaction-error-cmp-failed").join("\n");
        assert!(error_text.contains("Provider timed out while summarizing context."));

        // Expand completed manual summary.
        window.click("compaction-toggle-cmp-done-manual", cx);
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        assert!(
            input_focus.is_focused(window),
            "expanding compaction summary must not steal Composer focus"
        );
        assert_eq!(
            window.find("compaction-toggle-cmp-done-manual").label(),
            Some("Hide summary")
        );
        let summary_text = texts_within(window, "compaction-summary-cmp-done-manual").join("\n");
        assert!(summary_text.contains("Compacted Turn 1 findings."));
        assert!(summary_text.contains("Retained architecture invariants and test notes."));

        // Collapse completed manual summary again.
        window.click("compaction-toggle-cmp-done-manual", cx);
    });
    settle(&mut cx);

    cx.update(|window, _| {
        assert!(
            input_focus.is_focused(window),
            "collapsing compaction summary must not steal Composer focus"
        );
        assert!(
            window
                .try_find("compaction-summary-cmp-done-manual")
                .is_none()
        );
        assert_eq!(
            window.find("compaction-toggle-cmp-done-manual").label(),
            Some("Show summary")
        );
    });

    // 5. Simulate `load_older` on a tall scrollable timeline: anchor onto `cmp-split`, prepend
    //    earlier pre-compaction messages, and backfill `cmp-split`'s summary in place.
    let mut tall = preview();
    let session_key = tall.sessions[0].key.clone();
    tall.sessions[0].active_turn = None;
    let mut tall_items = vec![TimelineItem::Compaction(CompactionProjection {
        compaction_id: "cmp-split".to_owned(),
        source_command_id: None,
        is_manual: false,
        status: CompactionStatus::Completed,
        summary: None,
        shadowed_item_count: None,
        shadowed_token_count: None,
        anchor_seq: 12,
    })];
    for idx in 0..24 {
        tall_items.push(TimelineItem::User {
            id: format!("u-post-{idx}"),
            text: format!("Post-compaction message {idx}").into(),
            attachments: Vec::new(),
        });
    }
    tall.sessions[0].items = Rc::new(tall_items);
    tall.sessions[0].turns = Rc::new(vec![TurnSpan {
        number: 2,
        start: 1,
        len: 24,
    }]);
    replace(&mut cx, &view, tall.clone());

    let timeline_scroller = scroller(&view, &cx);
    // Row 0 is `cmp-split`; scroll up to anchor directly on it.
    timeline_scroller.update(&mut cx, |state, cx| {
        assert!(state.scroll_to_item(0, cx));
    });
    settle(&mut cx);
    let anchor_before = timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top());
    assert_eq!(anchor_before.item_ix, 0);
    cx.update(|window, _| {
        assert!(window.try_find("compaction-toggle-cmp-split").is_none());
        assert!(
            texts_within(window, "compaction-hint-cmp-split")
                .iter()
                .any(|t| t == "Summary in earlier history")
        );
    });

    // Prepend 4 pre-compaction messages (Turn 1) and backfill `cmp-split`'s summary + item count.
    let mut backfilled = tall;
    let mut combined = (0..4)
        .map(|idx| TimelineItem::User {
            id: format!("u-older-{idx}"),
            text: format!("Earlier pre-compaction message {idx}").into(),
            attachments: Vec::new(),
        })
        .collect::<Vec<_>>();
    combined.push(TimelineItem::Compaction(CompactionProjection {
        compaction_id: "cmp-split".to_owned(),
        source_command_id: None,
        is_manual: false,
        status: CompactionStatus::Completed,
        summary: Some("Backfilled summary recovered from earlier history page.".into()),
        shadowed_item_count: Some(4),
        shadowed_token_count: None,
        anchor_seq: 12,
    }));
    for idx in 0..24 {
        combined.push(TimelineItem::User {
            id: format!("u-post-{idx}"),
            text: format!("Post-compaction message {idx}").into(),
            attachments: Vec::new(),
        });
    }
    backfilled.sessions[0].items = Rc::new(combined);
    backfilled.sessions[0].turns = Rc::new(vec![
        TurnSpan {
            number: 1,
            start: 0,
            len: 4,
        },
        TurnSpan {
            number: 2,
            start: 5,
            len: 24,
        },
    ]);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.replace_projection(backfilled.clone(), Some(&session_key), window, cx);
        });
    });
    settle(&mut cx);

    let anchor_after = timeline_scroller.read_with(&cx, |state, _| state.logical_scroll_top());
    assert_eq!(
        anchor_after.item_ix, 4,
        "scroll anchor must shift by the 4 prepended pre-compaction rows so cmp-split stays in place"
    );
    assert_eq!(anchor_after.offset_in_item, anchor_before.offset_in_item);

    cx.update(|window, cx| {
        assert!(
            input_focus.is_focused(window),
            "load_older summary backfill must not steal Composer focus"
        );
        assert!(window.try_find("compaction-hint-cmp-split").is_none());
        assert!(
            texts_within(window, "compaction-metrics-cmp-split")
                .iter()
                .any(|t| t == "4 items"),
            "item count should render without padding missing token count with 0"
        );
        let split_toggle = window.find("compaction-toggle-cmp-split");
        assert_eq!(split_toggle.label(), Some("Show summary"));
        window.click("compaction-toggle-cmp-split", cx);
    });
    settle(&mut cx);

    cx.update(|window, _| {
        assert!(
            input_focus.is_focused(window),
            "expanding backfilled compaction summary must not steal Composer focus"
        );
        assert_eq!(
            window.find("compaction-toggle-cmp-split").label(),
            Some("Hide summary")
        );
        let summary_text = texts_within(window, "compaction-summary-cmp-split").join("\n");
        assert!(summary_text.contains("Backfilled summary recovered from earlier history page."));
    });

    // Scroll to top to confirm prepended pre-compaction messages are fully readable above `cmp-split`.
    timeline_scroller.update(&mut cx, |state, cx| {
        assert!(state.scroll_to_item(0, cx));
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("user-message-u-older-0").visible());
        assert!(
            texts_within(window, "user-message-u-older-0")
                .iter()
                .any(|t| t == "Earlier pre-compaction message 0")
        );
    });

    // Evicting `cmp-split` cleans up its open disclosure state so a later reappearance starts collapsed.
    let mut evicted = backfilled.clone();
    Rc::make_mut(&mut evicted.sessions[0].items)
        .retain(|item| !matches!(item, TimelineItem::Compaction(_)));
    evicted.sessions[0].turns = Rc::new(vec![TurnSpan {
        number: 1,
        start: 0,
        len: 28,
    }]);
    replace(&mut cx, &view, evicted);
    replace(&mut cx, &view, backfilled);
    timeline_scroller.update(&mut cx, |state, cx| {
        assert!(state.scroll_to_item(4, cx));
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.try_find("compaction-summary-cmp-split").is_none());
        assert_eq!(
            window.find("compaction-toggle-cmp-split").label(),
            Some("Show summary")
        );
    });
}

fn sample_uploaded_file(
    receipt_id: &str,
    name: &str,
    bytes: u64,
) -> metis::client::UploadedAttachment {
    metis::client::UploadedAttachment::File(metis::client::UploadedFileReceipt {
        receipt_id: receipt_id.to_owned(),
        file: FileAttachmentRef {
            attachment_id: format!("att-{receipt_id}"),
            name: name.to_owned(),
            bytes,
        },
    })
}

fn sample_uploaded_image(
    receipt_id: &str,
    name: &str,
    bytes: u64,
) -> metis::client::UploadedAttachment {
    metis::client::UploadedAttachment::Image(metis::client::UploadedImageReceipt {
        receipt_id: receipt_id.to_owned(),
        image: ImageAttachmentRef {
            attachment_id: format!("att-{receipt_id}"),
            media_type: "image/png".to_owned(),
            bytes,
            width: 16,
            height: 16,
            name: Some(name.to_owned()),
            original_dimensions: None,
        },
    })
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn attachment_composer_draft_strip_states_retry_remove_and_limits(cx: &mut TestAppContext) {
    use std::cell::Cell;

    use gpui_kit::{ClipboardEntry, ClipboardItem, ExternalPaths, Image, ImageFormat, Task};
    use metis::{
        client::{AttachmentErrorReason, ClientError, ImageLimitsProjection, UploadedAttachment},
        session_transport::HostConfigError,
    };

    use super::composer::{DraftAttachmentStatus, TestAttachmentUploader};

    let mut projection = preview();
    projection.sessions[0].image_limits = Some(ImageLimitsProjection {
        media_types: vec!["image/png".to_owned(), "image/jpeg".to_owned()],
        max_image_bytes: 1_024,
        max_images_per_message: 2,
        max_message_image_bytes: 1_500,
        max_image_pixels: 4_000_000,
        max_image_dimension: 4_096,
    });
    let (handle, view, _intents) = open_preview_at(cx, projection.clone(), 1440., 900.);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");

    // 1. Async uploading state + Remove cancels/ignores late completion.
    let (pending_tx, pending_rx) =
        tokio::sync::oneshot::channel::<Result<UploadedAttachment, HostConfigError>>();
    let pending_rx = RefCell::new(Some(pending_rx));
    let fail_once = Rc::new(Cell::new(true));
    let fail_once_clone = Rc::clone(&fail_once);
    let uploader: TestAttachmentUploader =
        Rc::new(move |_session, name, _source, media_type, cx| {
            if name == "slow-report.txt"
                && let Some(rx) = pending_rx.borrow_mut().take()
            {
                return cx.background_executor().spawn(async move {
                    rx.await.unwrap_or_else(|_| {
                        Err(HostConfigError::Offline {
                            operation: "session/uploadFileBinary",
                            reason: "channel dropped".to_owned(),
                        })
                    })
                });
            }
            if name == "flaky.png" && fail_once_clone.replace(false) {
                return Task::ready(Err(HostConfigError::Client {
                    operation: "session/uploadFileBinary",
                    source: Box::new(ClientError::Remote {
                        code: "session/attachment-invalid".to_owned(),
                        message: "too many pixels".to_owned(),
                        details: serde_json::json!({ "reason": "IMAGE_TOO_MANY_PIXELS" }),
                    }),
                }));
            }
            let uploaded = if media_type.is_some() {
                sample_uploaded_image(&format!("rcpt-{name}"), &name, 600)
            } else {
                sample_uploaded_file(&format!("rcpt-{name}"), &name, 256)
            };
            Task::ready(Ok(uploaded))
        });
    composer.update(&mut cx, |composer, _| {
        composer.set_attachment_uploader_for_test(uploader);
    });

    let slow_id = composer.update(&mut cx, |composer, cx| {
        composer
            .attach_bytes("slow-report.txt", vec![b'a'; 128], None, cx)
            .expect("slow attachment created")
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("composer-attachments").visible());
        assert!(
            window
                .find(format!("composer-attachment:{slow_id}"))
                .visible()
        );
        let texts = texts_within(window, &format!("composer-attachment:{slow_id}")).join(" ");
        assert!(
            texts.contains("Uploading…"),
            "uploading chip should render non-color Uploading… cue: {texts:?}"
        );
        let remove_bounds = window
            .find(format!("composer-attachment-remove:{slow_id}"))
            .bounds();
        assert!(
            remove_bounds.size.width >= px(24.) && remove_bounds.size.height >= px(24.),
            "Remove button below 24x24: {remove_bounds:?}"
        );
    });

    // Click Remove while uploading, then resolve the late channel and ensure it is ignored.
    cx.update(|window, cx| {
        window.click(format!("composer-attachment-remove:{slow_id}"), cx);
    });
    settle(&mut cx);
    let _ = pending_tx.send(Ok(sample_uploaded_file(
        "rcpt-late",
        "slow-report.txt",
        128,
    )));
    settle(&mut cx);
    assert!(
        composer.read_with(&cx, |composer, _| composer.draft_attachments().is_empty()),
        "removed uploading attachment must stay removed even if late upload resolves"
    );

    // 2. Failed upload shows reason + Retry upload button (>= 24x24); clicking Retry succeeds.
    let flaky_id = composer.update(&mut cx, |composer, cx| {
        composer
            .attach_bytes(
                "flaky.png",
                vec![1u8; 600],
                Some("image/png".to_owned()),
                cx,
            )
            .expect("flaky image accepted")
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(
            window
                .find(format!("composer-attachment-error:{flaky_id}"))
                .visible()
        );
        let err_text =
            texts_within(window, &format!("composer-attachment-error:{flaky_id}")).join(" ");
        assert!(
            err_text.contains("too many pixels"),
            "failed chip should map IMAGE_TOO_MANY_PIXELS copy: {err_text:?}"
        );
        let retry_btn = window.find(format!("composer-attachment-retry:{flaky_id}"));
        let retry_bounds = retry_btn.bounds();
        assert!(
            retry_bounds.size.width >= px(24.) && retry_bounds.size.height >= px(24.),
            "Retry button below 24x24: {retry_bounds:?}"
        );
        window.click(format!("composer-attachment-retry:{flaky_id}"), cx);
    });
    settle(&mut cx);
    assert!(matches!(
        composer.read_with(&cx, |c, _| c.draft_attachments()),
        ref list if list.len() == 1 && matches!(list[0].2, DraftAttachmentStatus::Ready(_))
    ));

    // 3. Clipboard paste: plain text returns false; image attaches; unsupported image MIME rejected.
    let text_handled = composer.update(&mut cx, |composer, cx| {
        composer.handle_clipboard_paste(&ClipboardItem::new_string("plain text".to_owned()), cx)
    });
    assert!(
        !text_handled,
        "plain text paste must pass through to Textarea"
    );

    let svg_clip_rejected = composer.update(&mut cx, |composer, cx| {
        composer
            .attach_clipboard_image(&Image::from_bytes(ImageFormat::Svg, b"<svg/>".to_vec()), cx)
    });
    assert!(svg_clip_rejected.is_none());
    assert!(
        composer
            .read_with(&cx, |c, _| c.attachment_feedback().map(str::to_owned))
            .is_some_and(|msg| msg.contains("Unsupported image format"))
    );

    let svg_rejected = composer.update(&mut cx, |composer, cx| {
        composer.attach_bytes(
            "icon.svg",
            b"<svg></svg>".to_vec(),
            Some("image/svg+xml".to_owned()),
            cx,
        )
    });
    assert!(svg_rejected.is_none());
    assert!(
        composer
            .read_with(&cx, |c, _| c.attachment_feedback().map(str::to_owned))
            .is_some_and(|msg| msg.contains("Unsupported image format"))
    );

    // 4. `imageLimits` pre-flight rejections: single-image limit, total-bytes limit, image-count limit.
    let oversized = composer.update(&mut cx, |composer, cx| {
        composer.attach_bytes(
            "huge.png",
            vec![2u8; 2_048],
            Some("image/png".to_owned()),
            cx,
        )
    });
    assert!(oversized.is_none());
    assert_eq!(
        composer.read_with(&cx, |c, _| c.attachment_feedback().map(str::to_owned)),
        Some("Image exceeds the 1 KB limit.".to_owned())
    );

    // Existing image is 600B; adding 1000B exceeds 1500B total message limit.
    let exceeds_total = composer.update(&mut cx, |composer, cx| {
        composer.attach_bytes(
            "second-big.png",
            vec![3u8; 1_000],
            Some("image/png".to_owned()),
            cx,
        )
    });
    assert!(exceeds_total.is_none());
    assert_eq!(
        composer.read_with(&cx, |c, _| c.attachment_feedback().map(str::to_owned)),
        Some("Total images exceed the 1.5 KB message limit.".to_owned())
    );

    // Pasting a 200B PNG via clipboard succeeds (count becomes 2, total 800B <= 1500B).
    let pasted_img = Image::from_bytes(ImageFormat::Png, vec![4u8; 200]);
    let pasted_item = ClipboardItem {
        entries: vec![ClipboardEntry::Image(pasted_img)],
    };
    let paste_handled = composer.update(&mut cx, |composer, cx| {
        composer.handle_clipboard_paste(&pasted_item, cx)
    });
    assert!(paste_handled);
    settle(&mut cx);
    assert_eq!(
        composer.read_with(&cx, |c, _| c.draft_attachments().len()),
        2
    );

    // Adding a 3rd small image hits `max_images_per_message = 2`.
    let third_img = composer.update(&mut cx, |composer, cx| {
        composer.attach_bytes(
            "third.png",
            vec![5u8; 100],
            Some("image/png".to_owned()),
            cx,
        )
    });
    assert!(third_img.is_none());
    assert_eq!(
        composer.read_with(&cx, |c, _| c.attachment_feedback().map(str::to_owned)),
        Some("Up to 2 images per message.".to_owned())
    );

    // 5. ExternalPaths drop rejects directories cleanly while accepting regular files.
    let temp_dir =
        std::env::temp_dir().join(format!("metis-composer-attach-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&temp_dir);
    std::fs::create_dir_all(&temp_dir).expect("create temp test dir");
    let file_path = temp_dir.join("notes.txt");
    std::fs::write(&file_path, b"hello attachment").expect("write temp file");

    composer.update(&mut cx, |composer, cx| {
        composer.handle_external_paths_drop(&ExternalPaths(vec![temp_dir.clone()].into()), cx);
    });
    settle(&mut cx);
    assert!(
        composer
            .read_with(&cx, |c, _| c.attachment_feedback().map(str::to_owned))
            .is_some_and(|msg| msg.contains("Folders cannot be attached"))
    );

    let file_id = composer.update(&mut cx, |composer, cx| {
        composer.attach_file_path(file_path.clone(), cx)
    });
    assert!(file_id.is_some());
    settle(&mut cx);
    assert_eq!(
        composer.read_with(&cx, |c, _| c.draft_attachments().len()),
        3
    );

    // 6. `FILE_NOT_STAGED` notice keeps draft attachments intact and marks Ready items retryable.
    let not_staged_msg =
        super::host_bridge::attachment_error_copy(&AttachmentErrorReason::FileNotStaged);
    composer.update(&mut cx, |composer, cx| {
        composer.show_notices(&[not_staged_msg], cx);
    });
    settle(&mut cx);
    let after_expired = composer.read_with(&cx, |c, _| c.draft_attachments());
    assert_eq!(after_expired.len(), 3);
    assert!(
        after_expired
            .iter()
            .all(|(_, _, status)| matches!(status, DraftAttachmentStatus::Failed { .. })),
        "FILE_NOT_STAGED must keep attachments and mark Ready items retryable: {after_expired:?}"
    );

    // 7. Session draft isolation: switching to Session two hides Session one's attachments.
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
    });
    settle(&mut cx);
    assert!(composer.read_with(&cx, |c, _| c.draft_attachments().is_empty()));
    cx.update(|window, _| {
        assert!(window.try_find("composer-attachments").is_none());
    });
    let s2_id = composer.update(&mut cx, |composer, cx| {
        composer.attach_bytes("session-two.txt", b"s2".to_vec(), None, cx)
    });
    assert!(s2_id.is_some());
    settle(&mut cx);
    assert_eq!(
        composer.read_with(&cx, |c, _| c.draft_attachments().len()),
        1
    );

    // Switching back to Session one restores its 3 draft attachments intact.
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("one"), window, cx));
    });
    settle(&mut cx);
    assert_eq!(
        composer.read_with(&cx, |c, _| c.draft_attachments().len()),
        3
    );

    // 8. Offline disables the Attach file… button cleanly.
    let mut offline = projection;
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    cx.update(|window, _| {
        assert_eq!(window.find("composer-attach").disabled(), Some(true));
    });

    let _ = std::fs::remove_dir_all(&temp_dir);
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn attachment_composer_submit_attachment_only_and_slash_command_gate(cx: &mut TestAppContext) {
    use metis::client::{
        CommandDescriptor, CommandInputDescriptor, CommandSubmitAttachment, PromptMode, PromptPart,
    };

    use super::composer::DraftAttachmentStatus;

    let commands = Rc::new(vec![
        CommandDescriptor {
            definition_id: Some("builtin:compact".to_owned()),
            name: "compact".to_owned(),
            description: "Compact conversation history".to_owned(),
            input: Some(CommandInputDescriptor {
                hint: "<focus>".to_owned(),
                attachments: false,
            }),
        },
        CommandDescriptor {
            definition_id: Some("builtin:goal".to_owned()),
            name: "goal".to_owned(),
            description: "Set session goal with optional files".to_owned(),
            input: Some(CommandInputDescriptor {
                hint: "<goal>".to_owned(),
                attachments: true,
            }),
        },
    ]);
    let initial = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Ready(commands),
        in_flight: Vec::new(),
    });
    let (handle, view, intents) = open_preview_at(cx, initial, 1440., 900.);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let key = session("one");
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let draft_input = input(&view, &cx);

    // 1. Uploading attachment blocks submit and shows honest feedback.
    let uploading_id = composer.update(&mut cx, |composer, cx| {
        composer.set_draft_attachment_for_test(
            "pending.png",
            Some("image/png".to_owned()),
            512,
            DraftAttachmentStatus::Uploading,
            cx,
        )
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(window.find("composer-submit").disabled(), Some(true));
        composer.update(cx, |composer, cx| composer.submit(window, cx));
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
    assert_eq!(
        composer.read_with(&cx, |c, _| c.feedback()),
        Some("Wait for attachments to finish uploading.".to_owned())
    );
    composer.update(&mut cx, |composer, cx| {
        composer.remove_draft_attachment(uploading_id, cx);
    });
    settle(&mut cx);

    // 2. Failed attachment blocks submit with recovery guidance.
    let failed_id = composer.update(&mut cx, |composer, cx| {
        composer.set_draft_attachment_for_test(
            "broken.png",
            Some("image/png".to_owned()),
            512,
            DraftAttachmentStatus::Failed {
                message: "Upload failed".to_owned(),
            },
            cx,
        )
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_eq!(window.find("composer-submit").disabled(), Some(true));
        composer.update(cx, |composer, cx| composer.submit(window, cx));
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
    assert_eq!(
        composer.read_with(&cx, |c, _| c.feedback()),
        Some("Retry or remove failed attachments before sending.".to_owned())
    );
    composer.update(&mut cx, |composer, cx| {
        composer.remove_draft_attachment(failed_id, cx);
    });
    settle(&mut cx);

    // 3. Attachment-only submit (empty text + Ready attachment) enables Send, emits SendParts,
    //    and clears draft attachments on Recorded.
    composer.update(&mut cx, |composer, cx| {
        composer.set_draft_attachment_for_test(
            "diagram.png",
            Some("image/png".to_owned()),
            1_024,
            DraftAttachmentStatus::Ready(sample_uploaded_image("rcpt-img-1", "diagram.png", 1_024)),
            cx,
        );
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert_ne!(window.find("composer-submit").disabled(), Some(true));
        window.click("composer-submit", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::SendParts {
            session: key.clone(),
            generation: 1,
            request_id: "metis:test-device:1".to_owned(),
            parts: vec![PromptPart::File {
                receipt_id: "rcpt-img-1".to_owned(),
            }],
            mode: PromptMode::Queue,
        }]
    );
    assert!(
        composer.read_with(&cx, |c, _| c.draft_attachments().is_empty()),
        "Recorded attachment-only submit must clear draft attachments"
    );
    intents.borrow_mut().clear();

    // 4. `/compact` does NOT accept attachments: blocks before sending, preserves draft + attachment.
    composer.update(&mut cx, |composer, cx| {
        composer.set_draft_attachment_for_test(
            "spec.md",
            None,
            2_048,
            DraftAttachmentStatus::Ready(sample_uploaded_file("rcpt-file-1", "spec.md", 2_048)),
            cx,
        );
    });
    set_draft(&mut cx, &view, "/compact", 8..8);
    cx.update(|window, cx| {
        assert_eq!(window.find("composer-submit").label(), Some("Run command"));
        assert_ne!(window.find("composer-submit").disabled(), Some(true));
        window.click("composer-submit", cx);
    });
    settle(&mut cx);
    assert!(
        intents.borrow().is_empty(),
        "/compact must be blocked before sending when attachments are present"
    );
    assert_eq!(
        composer.read_with(&cx, |c, _| c.slash_feedback().map(str::to_owned)),
        Some("/compact does not accept attachments. Remove attachments to run it.".to_owned())
    );
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "/compact"
    );
    assert_eq!(
        composer.read_with(&cx, |c, _| c.draft_attachments().len()),
        1,
        "blocking /compact must preserve attached files"
    );

    // 5. `/goal` DOES accept attachments: sends CommandSubmitAttachment::File, preserves on
    //    MatchedError, and clears both text & attachments on MatchedSuccess.
    set_draft(&mut cx, &view, "/goal ship attachments", 22..22);
    cx.update(|window, cx| {
        window.click("composer-submit", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::ExecuteSlashCommand {
            session: key.clone(),
            line: "/goal ship attachments".to_owned(),
            attachments: vec![CommandSubmitAttachment::File {
                receipt_id: "rcpt-file-1".to_owned(),
            }],
        }]
    );

    // MatchedError keeps BOTH draft text and attachments.
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.deliver_slash_command_completion(
                &key,
                CommandCompletion {
                    request_id: 1,
                    line: "/goal ship attachments".to_owned(),
                    outcome: CommandOutcome::MatchedError {
                        command_id: "cmd-goal-err".to_owned(),
                        text: "Goal validation failed".to_owned(),
                    },
                },
                window,
                cx,
            );
        });
    });
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "/goal ship attachments"
    );
    assert_eq!(
        composer.read_with(&cx, |c, _| c.draft_attachments().len()),
        1
    );

    // Re-submit `/goal` and settle with MatchedSuccess -> clears BOTH text and attachments!
    intents.borrow_mut().clear();
    cx.update(|window, cx| {
        window.click("composer-submit", cx);
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.deliver_slash_command_completion(
                &key,
                CommandCompletion {
                    request_id: 2,
                    line: "/goal ship attachments".to_owned(),
                    outcome: CommandOutcome::MatchedSuccess {
                        command_id: "cmd-goal-ok".to_owned(),
                        text: Some("Goal updated".to_owned()),
                        source_event_seq: Some(42),
                    },
                },
                window,
                cx,
            );
        });
    });
    settle(&mut cx);
    assert_eq!(draft_input.read_with(&cx, |input, _| input.value()), "");
    assert!(
        composer.read_with(&cx, |c, _| c.draft_attachments().is_empty()),
        "MatchedSuccess must clear submitted slash-command attachments"
    );
}

#[gpui_kit::test]
fn attachment_composer_queue_item_with_attachments_disables_edit(cx: &mut TestAppContext) {
    let mut projection = preview();
    projection.sessions[0].execution = ExecutionState::Running;
    projection.sessions[0].queue = vec![
        QueueItemProjection {
            id: "q-att".to_owned(),
            text: "Review this screenshot".to_owned(),
            has_attachments: true,
            attachment_count: 2,
        },
        QueueItemProjection {
            id: "q-text".to_owned(),
            text: "Plain follow-up text".to_owned(),
            has_attachments: false,
            attachment_count: 0,
        },
    ];
    let (handle, _view, intents) = open_preview_at(cx, projection, 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    cx.update(|window, cx| {
        // Attachment queue item renders readonly preview + attachment badge + disabled Edit button.
        assert!(window.find("queue-attachments:q-att").visible());
        let badge = texts_within(window, "queue-attachments:q-att").join(" ");
        assert!(
            badge.contains("2 attachments"),
            "expected attachment count badge, got {badge:?}"
        );
        assert!(window.find("queue-readonly:q-att").visible());
        assert!(
            window.try_find("queue-editor:q-att").is_none(),
            "queued item with attachments must not render an inline text editor"
        );
        let disabled_edit = window.find("queue-edit-disabled:q-att");
        assert_eq!(disabled_edit.disabled(), Some(true));
        let edit_bounds = disabled_edit.bounds();
        assert!(
            edit_bounds.size.width >= px(24.) && edit_bounds.size.height >= px(24.),
            "disabled Edit button below 24x24: {edit_bounds:?}"
        );

        // Plain-text queue item remains editable as before.
        assert!(window.find("queue-editor:q-text").visible());
        assert!(window.try_find("queue-edit-disabled:q-text").is_none());

        // Steer and Remove remain fully functional on the attachment queue item.
        assert_ne!(window.find("queue-steer:q-att").disabled(), Some(true));
        assert_ne!(window.find("queue-remove:q-att").disabled(), Some(true));
        window.click("queue-steer:q-att", cx);
        window.click("queue-remove:q-att", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[
            SessionIntent::SteerQueued {
                session: session("one"),
                generation: 1,
                item_id: "q-att".to_owned(),
            },
            SessionIntent::RemoveQueued {
                session: session("one"),
                generation: 1,
                item_id: "q-att".to_owned(),
            },
        ]
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn attachment_timeline_renders_images_files_offloaded_retry_and_preview_dialog(
    cx: &mut TestAppContext,
) {
    use std::sync::{Arc, Mutex};

    use gpui_kit::{
        AppContext as _, Context, Entity, Image, ImageFormat, Render, Window,
        component::{WindowExt as _, text::TextViewState},
        div,
        prelude::*,
    };
    use metis::client::{FileAttachmentRef, ImageAttachmentRef};

    use crate::workbench::markdown::{AgentMarkdown, MarkdownEvent};

    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    struct MarkdownProbeView {
        state: Entity<TextViewState>,
        events: Arc<Mutex<Vec<MarkdownEvent>>>,
    }

    impl Render for MarkdownProbeView {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            let events = Arc::clone(&self.events);
            div()
                .w_full()
                .child(AgentMarkdown::new(&self.state).observe(move |event| {
                    events.lock().expect("lock markdown events").push(event);
                }))
        }
    }

    let ready_img = Arc::new(Image::from_bytes(ImageFormat::Png, TINY_PNG.to_vec()));
    let img_attach_only = ImageAttachmentRef {
        attachment_id: "sha256:img-attach-only".to_owned(),
        media_type: "image/png".to_owned(),
        bytes: 4_096,
        width: 320,
        height: 200,
        name: Some("solo-capture.png".to_owned()),
        original_dimensions: None,
    };
    let img_loading = ImageAttachmentRef {
        attachment_id: "sha256:img-loading".to_owned(),
        media_type: "image/png".to_owned(),
        bytes: 8_192,
        width: 400,
        height: 300,
        name: Some("pending-frame.png".to_owned()),
        original_dimensions: None,
    };
    let img_offloaded = ImageAttachmentRef {
        attachment_id: "sha256:img-offloaded".to_owned(),
        media_type: "image/png".to_owned(),
        bytes: 24_576,
        width: 640,
        height: 480,
        name: Some("arch\u{202E}diagram.png".to_owned()),
        original_dimensions: None,
    };
    let img_failed = ImageAttachmentRef {
        attachment_id: "sha256:img-failed".to_owned(),
        media_type: "image/png".to_owned(),
        bytes: 16_384,
        width: 500,
        height: 320,
        name: Some("flaky-capture.png".to_owned()),
        original_dimensions: None,
    };
    let file_ref = FileAttachmentRef {
        attachment_id: "sha256:file-report".to_owned(),
        name: "diagnostic-report.txt".to_owned(),
        bytes: 12_698,
    };

    let mut projection = preview();
    projection.sessions[0].items = Rc::new(vec![
        TimelineItem::User {
            id: "u-attach-only".to_owned(),
            text: Rc::from(""),
            attachments: vec![
                UserAttachmentProjection::File(file_ref),
                UserAttachmentProjection::Image {
                    attachment: img_attach_only.clone(),
                    image_index: 0,
                    offloaded: false,
                },
            ],
        },
        TimelineItem::User {
            id: "u-mixed".to_owned(),
            text: Rc::from("Inspect these captures"),
            attachments: vec![
                UserAttachmentProjection::Image {
                    attachment: img_loading.clone(),
                    image_index: 0,
                    offloaded: false,
                },
                UserAttachmentProjection::Image {
                    attachment: img_offloaded.clone(),
                    image_index: 1,
                    offloaded: true,
                },
                UserAttachmentProjection::Image {
                    attachment: img_failed.clone(),
                    image_index: 2,
                    offloaded: false,
                },
            ],
        },
    ]);
    projection.sessions[0].turns = Rc::new(Vec::new());

    let (handle, view, _) = open_preview_at(cx, projection, 1440., 900.);
    {
        let mut cx = visual(handle, cx);
        cx.update(|window, _| window.activate_window());

        let key = session("one");
        let retried_calls = Rc::new(RefCell::new(Vec::<(String, bool)>::new()));
        let retried_calls_hook = Rc::clone(&retried_calls);
        let ready_for_retry = Arc::clone(&ready_img);

        view.update(&mut cx, |workbench, cx| {
            workbench.set_attachment_image_state_for_test(
                &key,
                &img_attach_only.attachment_id,
                AttachmentLoadState::Ready(Arc::clone(&ready_img)),
                cx,
            );
            workbench.set_attachment_image_state_for_test(
                &key,
                &img_loading.attachment_id,
                AttachmentLoadState::Loading,
                cx,
            );
            workbench.set_attachment_image_state_for_test(
                &key,
                &img_offloaded.attachment_id,
                AttachmentLoadState::Ready(Arc::clone(&ready_img)),
                cx,
            );
            workbench.set_attachment_image_state_for_test(
                &key,
                &img_failed.attachment_id,
                AttachmentLoadState::Failed("Timed out reading image from Host.".to_owned()),
                cx,
            );
            workbench.set_attachment_image_fetch_for_test(Some(Rc::new(
                move |_session, attachment, force_retry| {
                    retried_calls_hook
                        .borrow_mut()
                        .push((attachment.attachment_id.clone(), force_retry));
                    Some(AttachmentLoadState::Ready(Arc::clone(&ready_for_retry)))
                },
            )));
        });
        settle(&mut cx);

        let offloaded_focus = view
            .read_with(&cx, |workbench, _| workbench.timeline.clone())
            .expect("timeline")
            .read_with(&cx, |timeline, _| {
                timeline.attachment_focus("u-mixed", 1, &img_offloaded.attachment_id)
            })
            .expect("focus handle for offloaded ready image");

        // 1. Attachment-only user message omits empty text block and renders file card + ready image.
        cx.update(|window, cx| {
            assert!(
                window.try_find("user-message-text-u-attach-only").is_none(),
                "attachment-only user message must omit empty text node"
            );
            let file_text = texts_within(window, "user-attachment-file:u-attach-only:0").join(" ");
            assert!(
                file_text.contains("diagnostic-report.txt") && file_text.contains("12.4 KB"),
                "file card should render filename and human-readable byte size, got {file_text:?}"
            );
            assert!(
                window
                    .find("user-attachment-image-preview:u-attach-only:1")
                    .visible()
            );

            // 2. Mixed user message renders text + Loading + Ready/Offloaded + Failed/Retry.
            let mixed_text = texts_within(window, "user-message-text-u-mixed").join(" ");
            assert!(mixed_text.contains("Inspect these captures"));

            let loading_text =
                texts_within(window, "user-attachment-image-loading:u-mixed:0").join(" ");
            assert!(
                loading_text.contains("Loading image…"),
                "expected loading indicator copy, got {loading_text:?}"
            );

            let offloaded_badge =
                texts_within(window, "user-attachment-image-offloaded:u-mixed:1").join(" ");
            assert!(
                offloaded_badge.contains("Offloaded from context"),
                "expected explicit offloaded badge, got {offloaded_badge:?}"
            );
            let offloaded_tile_text =
                texts_within(window, "user-attachment-image:u-mixed:1").join(" ");
            assert!(
                !offloaded_tile_text.contains('\u{202E}')
                    && offloaded_tile_text.contains("archdiagram.png"),
                "bidi control char must be stripped from filename, got {offloaded_tile_text:?}"
            );

            let preview_trigger = window.find("user-attachment-image-preview:u-mixed:1");
            let trigger_bounds = preview_trigger.bounds();
            assert!(
                trigger_bounds.size.width >= px(24.) && trigger_bounds.size.height >= px(24.),
                "preview trigger below 24x24: {trigger_bounds:?}"
            );

            let failed_text =
                texts_within(window, "user-attachment-image-failed:u-mixed:2").join(" ");
            assert!(
                failed_text.contains("Timed out reading image from Host."),
                "expected failed error message, got {failed_text:?}"
            );
            let retry_btn = window.find("user-attachment-image-retry:u-mixed:2");
            let retry_bounds = retry_btn.bounds();
            assert!(
                retry_bounds.size.width >= px(24.) && retry_bounds.size.height >= px(24.),
                "retry button below 24x24: {retry_bounds:?}"
            );

            // 3. Click ready offloaded thumbnail to open centered Layer-4 preview Dialog.
            window.click("user-attachment-image-preview:u-mixed:1", cx);
        });
        settle(&mut cx);

        // 4. Verify preview Dialog header, metadata, offloaded badge, image, and Close focus restore.
        cx.update(|window, cx| {
            assert!(window.has_active_dialog(cx));
            let header_text = texts_within(window, "image-preview-header").join(" ");
            assert!(
                header_text.contains("archdiagram.png")
                    && header_text.contains("640×480")
                    && header_text.contains("24 KB")
                    && header_text.contains("Offloaded from context"),
                "unexpected preview dialog header copy: {header_text:?}"
            );
            assert!(window.find("image-preview-image").visible());
            let close_bounds = window.find("image-preview-close").bounds();
            assert!(
                close_bounds.size.width >= px(24.) && close_bounds.size.height >= px(24.),
                "preview close button below 24x24: {close_bounds:?}"
            );
            window.click("image-preview-close", cx);
        });
        settle(&mut cx);

        cx.update(|window, cx| {
            assert!(
                !window.has_active_dialog(cx),
                "preview Dialog must close when Close is clicked"
            );
            assert!(
                offloaded_focus.is_focused(window),
                "closing preview Dialog must restore focus to the trigger thumbnail"
            );
        });
        assert!(view.read_with(&cx, |v, _| v.active_image_preview().is_none()));

        // 5. Re-open preview Dialog and verify Escape closes it and restores focus.
        cx.update(|window, cx| {
            window.click("user-attachment-image-preview:u-mixed:1", cx);
        });
        settle(&mut cx);
        assert!(cx.update(Window::has_active_dialog));
        cx.simulate_keystrokes("escape");
        settle(&mut cx);
        cx.update(|window, cx| {
            assert!(!window.has_active_dialog(cx));
            assert!(
                offloaded_focus.is_focused(window),
                "Escape closing preview Dialog must restore focus to the trigger thumbnail"
            );
        });

        // 6. Click Retry on the failed image and verify it transitions cleanly to Ready.
        cx.update(|window, cx| {
            window.click("user-attachment-image-retry:u-mixed:2", cx);
        });
        settle(&mut cx);
        assert_eq!(
            retried_calls.borrow().as_slice(),
            &[(img_failed.attachment_id.clone(), true)]
        );
        cx.update(|window, _| {
            assert!(
                window
                    .try_find("user-attachment-image-failed:u-mixed:2")
                    .is_none(),
                "failed slot should clear after successful retry"
            );
            assert!(
                window
                    .find("user-attachment-image-preview:u-mixed:2")
                    .visible(),
                "retried image should render ready thumbnail preview trigger"
            );
        });

        // 7. Re-open preview Dialog and switch sessions: verify fail-closed auto-close.
        cx.update(|window, cx| {
            window.click("user-attachment-image-preview:u-mixed:1", cx);
        });
        settle(&mut cx);
        assert!(view.read_with(&cx, |v, _| v.active_image_preview().is_some()));
        cx.update(|window, cx| {
            view.update(cx, |workbench, cx| {
                workbench.open_session(session("two"), window, cx);
            });
        });
        settle(&mut cx);
        assert!(view.read_with(&cx, |v, _| v.active_image_preview().is_none()));
        assert!(!cx.update(Window::has_active_dialog));
    }

    // 8. Verify section-6 boundary: AgentMarkdown still rejects remote and data: Markdown images.
    let md_events = Arc::new(Mutex::new(Vec::new()));
    let md_events_probe = Arc::clone(&md_events);
    let md_window = cx.add_window(move |window, cx| {
        let probe = cx.new(move |cx| {
            let state = cx.new(|cx| {
                TextViewState::markdown(
                    "![remote](https://example.com/evil.png)\n\n![inline](data:image/png;base64,iVBORw0KGgo=)",
                    cx,
                )
            });
            MarkdownProbeView {
                state,
                events: md_events_probe,
            }
        });
        Root::new(probe, window, cx)
    });
    let mut md_cx = visual(md_window, cx);
    settle(&mut md_cx);
    let observed = md_events.lock().expect("lock markdown events").clone();
    assert!(
        observed.contains(&MarkdownEvent::ImageRejected(
            "https://example.com/evil.png".to_owned()
        )),
        "AgentMarkdown must keep rejecting remote Markdown images, observed={observed:?}"
    );
    assert!(
        observed.contains(&MarkdownEvent::ImageRejected(
            "data:image/png;base64,iVBORw0KGgo=".to_owned()
        )),
        "AgentMarkdown must keep rejecting data: Markdown images, observed={observed:?}"
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn attachment_dialog_mutual_exclusion_cache_pruning_and_submit_limits(cx: &mut TestAppContext) {
    use gpui_kit::{Image, ImageFormat};
    use metis::client::{
        ImageAttachmentRef, ImageLimitsProjection, PERMISSION_PRESET_AUTO,
        PERMISSION_PRESET_DANGER_FULL_ACCESS,
    };

    use super::{
        AttachmentLoadState, TimelineItem, UserAttachmentProjection,
        composer::DraftAttachmentStatus,
    };

    let mut initial = permission_preview_with_auto();
    let img_attachment = ImageAttachmentRef {
        attachment_id: "att-dialog-race".to_owned(),
        media_type: "image/png".to_owned(),
        bytes: 4_096,
        width: 320,
        height: 240,
        name: Some("race-preview.png".to_owned()),
        original_dimensions: None,
    };
    Rc::make_mut(&mut initial.sessions[0].items).push(TimelineItem::User {
        id: "u-dialog-race".to_owned(),
        text: "Preview race check".into(),
        attachments: vec![UserAttachmentProjection::Image {
            attachment: img_attachment.clone(),
            image_index: 0,
            offloaded: false,
        }],
    });

    let (handle, view, intents) = open_preview_at(cx, initial.clone(), 1440., 900.);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let key_one = session("one");
    let key_two = session("two");
    let ready_img = Arc::new(Image::from_bytes(ImageFormat::Png, vec![1, 2, 3, 4]));
    view.update(&mut cx, |workbench, cx| {
        workbench.set_attachment_image_state_for_test(
            &key_one,
            &img_attachment.attachment_id,
            AttachmentLoadState::Ready(Arc::clone(&ready_img)),
            cx,
        );
        workbench.set_attachment_image_state_for_test(
            &key_two,
            "att-session-two",
            AttachmentLoadState::Ready(Arc::clone(&ready_img)),
            cx,
        );
    });
    settle(&mut cx);

    // 1. Open high-risk permission confirmation Dialog, asynchronously invalidate it
    //    (removing `auto`), render once so Workbench queues its deferred cleanup, then
    //    open the image preview Dialog: the deferred permission cleanup must NEVER
    //    cross-close the newly active image preview Dialog.
    cx.update(|window, cx| {
        view.update(cx, |workbench, cx| {
            let result = workbench.request_session_permission_preset(
                &key_one,
                PERMISSION_PRESET_AUTO.to_owned(),
                None,
                window,
                cx,
            );
            assert_eq!(result, EffectResult::Recorded);
        });
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.has_active_dialog(cx));
        assert!(window.try_find("permission-confirm-dialog").is_some());
    });

    let without_auto = Rc::new(crate::workbench::preview::permission_catalog());
    cx.update(|window, cx| {
        view.update(cx, |workbench, cx| {
            workbench.apply_permission_catalog_to_sessions(
                &PermissionCatalogState::Ready(Rc::clone(&without_auto)),
                cx,
            );
        });
        window.render_frame(cx);
        view.update(cx, |workbench, cx| {
            workbench.open_image_preview(
                key_one.clone(),
                img_attachment.clone(),
                false,
                None,
                window,
                cx,
            );
        });
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        assert!(
            window.has_active_dialog(cx),
            "async permission dialog invalidation must not cross-close newly opened image preview Dialog"
        );
        assert!(window.find("image-preview-image").visible());
        assert!(window.try_find("permission-confirm-dialog").is_none());
    });
    view.read_with(&cx, |workbench, _| {
        assert!(workbench.active_image_preview().is_some());
        assert!(workbench.active_image_preview_dialog_seq().is_some());
        assert!(workbench.pending_permission_confirmation().is_none());
        assert!(workbench.active_permission_dialog_seq().is_none());
    });

    // 2. Opening a permission confirmation Dialog while image preview is open clears
    //    image preview cleanly without cross-closing the newly active permission Dialog.
    cx.update(|window, cx| {
        view.update(cx, |workbench, cx| {
            let result = workbench.request_session_permission_preset(
                &key_one,
                PERMISSION_PRESET_DANGER_FULL_ACCESS.to_owned(),
                None,
                window,
                cx,
            );
            assert_eq!(result, EffectResult::Recorded);
        });
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        assert!(
            window.has_active_dialog(cx),
            "opening permission Dialog while image preview is open must keep permission Dialog active"
        );
        assert!(window.try_find("permission-confirm-dialog").is_some());
        assert!(window.try_find("image-preview-image").is_none());
    });
    view.read_with(&cx, |workbench, _| {
        assert!(workbench.pending_permission_confirmation().is_some());
        assert!(workbench.active_permission_dialog_seq().is_some());
        assert!(workbench.active_image_preview().is_none());
        assert!(workbench.active_image_preview_dialog_seq().is_none());
    });

    // 3. Opening image preview while permission confirmation Dialog is open clears
    //    the permission confirmation cleanly and keeps image preview active.
    cx.update(|window, cx| {
        view.update(cx, |workbench, cx| {
            workbench.open_image_preview(
                key_one.clone(),
                img_attachment.clone(),
                false,
                None,
                window,
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.has_active_dialog(cx));
        assert!(window.find("image-preview-image").visible());
        assert!(window.try_find("permission-confirm-dialog").is_none());
        window.click("image-preview-close", cx);
    });
    settle(&mut cx);
    assert!(!cx.update(Window::has_active_dialog));

    // 4. Pruning closed Sessions via `replace_projection` drops removed Session entries
    //    from `attachment_images` while preserving live Session entries.
    let mut pruned = initial.clone();
    pruned.sessions.retain(|s| s.key == key_one);
    replace(&mut cx, &view, pruned.clone());
    view.read_with(&cx, |workbench, _| {
        assert!(
            workbench
                .attachment_image_state(&key_two, "att-session-two")
                .is_none(),
            "removed Session attachment cache entries must be pruned"
        );
        assert!(
            workbench
                .attachment_image_state(&key_one, &img_attachment.attachment_id)
                .is_some(),
            "live Session attachment cache entries must remain cached"
        );
    });

    // 5. `validate_ready_attachments_for_submit` rejects a staged image when Host
    //    tightens `max_image_bytes` or removes its `media_type` after staging.
    let composer = view
        .read_with(&cx, |workbench, _| workbench.composer.clone())
        .expect("Composer");
    composer.update(&mut cx, |composer, cx| {
        composer.set_draft_attachment_for_test(
            "large-diagram.png",
            Some("image/png".to_owned()),
            2_048,
            DraftAttachmentStatus::Ready(sample_uploaded_image(
                "rcpt-tight-limit",
                "large-diagram.png",
                2_048,
            )),
            cx,
        );
    });
    settle(&mut cx);

    let mut tightened_bytes = pruned.clone();
    tightened_bytes.sessions[0].image_limits = Some(ImageLimitsProjection {
        media_types: vec!["image/png".to_owned(), "image/jpeg".to_owned()],
        max_image_bytes: 1_024,
        max_images_per_message: 4,
        max_message_image_bytes: 10_000,
        max_image_pixels: 4_000_000,
        max_image_dimension: 4_096,
    });
    replace(&mut cx, &view, tightened_bytes);

    cx.update(|window, cx| {
        composer.update(cx, |composer, cx| composer.submit(window, cx));
    });
    settle(&mut cx);
    assert!(
        intents.borrow().is_empty(),
        "submit must be rejected when staged image exceeds newly tightened max_image_bytes"
    );
    assert!(
        composer
            .read_with(&cx, |c, _| c.feedback())
            .is_some_and(|msg| msg.contains("Image exceeds the 1 KB limit.")),
        "expected per-image limit feedback, got {:?}",
        composer.read_with(&cx, |c, _| c.feedback())
    );
    assert_eq!(
        composer.read_with(&cx, |c, _| c.draft_attachments().len()),
        1
    );

    let mut tightened_media_type = pruned;
    tightened_media_type.sessions[0].image_limits = Some(ImageLimitsProjection {
        media_types: vec!["image/jpeg".to_owned()],
        max_image_bytes: 10_000,
        max_images_per_message: 4,
        max_message_image_bytes: 20_000,
        max_image_pixels: 4_000_000,
        max_image_dimension: 4_096,
    });
    replace(&mut cx, &view, tightened_media_type);

    cx.update(|window, cx| {
        composer.update(cx, |composer, cx| composer.submit(window, cx));
    });
    settle(&mut cx);
    assert!(
        intents.borrow().is_empty(),
        "submit must be rejected when staged image media_type is no longer allowed"
    );
    assert!(
        composer
            .read_with(&cx, |c, _| c.feedback())
            .is_some_and(|msg| msg.contains("PNG, JPEG, WebP, or GIF")),
        "expected unsupported image type feedback, got {:?}",
        composer.read_with(&cx, |c, _| c.feedback())
    );
}

#[test]
fn file_reference_parse_trigger_unquoted_quoted_multiline_and_email_boundaries() {
    use super::composer::{FileReferenceTrigger, parse_file_reference_trigger};

    let expected = |start_byte: usize, end_byte: usize, query: &str, quoted: bool| {
        Some(FileReferenceTrigger {
            start_byte,
            end_byte,
            query: query.to_owned(),
            quoted,
        })
    };

    // Start of text, after whitespace, mid-sentence after slash command, and after newline.
    assert_eq!(
        parse_file_reference_trigger("@", 1),
        expected(0, 1, "", false)
    );
    assert_eq!(
        parse_file_reference_trigger("@src/main.rs", 12),
        expected(0, 12, "src/main.rs", false)
    );
    assert_eq!(
        parse_file_reference_trigger("check @src", 10),
        expected(6, 10, "src", false)
    );
    assert_eq!(
        parse_file_reference_trigger("/goal @src", 10),
        expected(6, 10, "src", false)
    );
    assert_eq!(
        parse_file_reference_trigger("line 1\n@src", 11),
        expected(7, 11, "src", false)
    );

    // Cursor in the middle of a prompt only inspects up to the cursor.
    let mid = "check @src please";
    assert_eq!(
        parse_file_reference_trigger(mid, 10),
        expected(6, 10, "src", false)
    );
    assert_eq!(parse_file_reference_trigger(mid, 3), None);
    assert_eq!(parse_file_reference_trigger(mid, mid.len()), None);

    // Quoted `@"` allows spaces until closing `"` or newline.
    assert_eq!(
        parse_file_reference_trigger("@\"my dir/fi", 11),
        expected(0, 11, "my dir/fi", true)
    );
    assert_eq!(
        parse_file_reference_trigger("read @\"my dir/fi", 16),
        expected(5, 16, "my dir/fi", true)
    );
    assert_eq!(
        parse_file_reference_trigger("@\"a b\" @\"c d", 12),
        expected(7, 12, "c d", true)
    );
    assert_eq!(
        parse_file_reference_trigger("@\"a b\" @src", 11),
        expected(7, 11, "src", false)
    );

    // Closing `"` terminates the quoted trigger.
    assert_eq!(
        parse_file_reference_trigger("@\"my dir/file.txt\"", 18),
        None
    );
    assert_eq!(
        parse_file_reference_trigger("@\"my dir/file.txt\" ", 19),
        None
    );
    assert_eq!(parse_file_reference_trigger("@\"\"", 3), None);

    // Multibyte UTF-8 text and non-char-boundary cursor offsets clamp safely without panicking.
    let cjk = "查看 @文档/设计.md";
    assert_eq!(
        parse_file_reference_trigger(cjk, cjk.len()),
        expected("查看 ".len(), cjk.len(), "文档/设计.md", false)
    );
    // Byte offset inside the 3-byte UTF-8 sequence for `文` clamps down to the char boundary.
    let mid_char = "查看 @".len() + 1;
    assert!(!cjk.is_char_boundary(mid_char));
    assert_eq!(
        parse_file_reference_trigger(cjk, mid_char),
        expected("查看 ".len(), "查看 @".len(), "", false)
    );
    assert_eq!(
        parse_file_reference_trigger(cjk, cjk.len() + 99),
        expected("查看 ".len(), cjk.len(), "文档/设计.md", false)
    );

    // Emails and mid-word `@` never trigger.
    assert_eq!(parse_file_reference_trigger("foo@bar.com", 11), None);
    assert_eq!(parse_file_reference_trigger("email foo@bar.com", 17), None);
    assert_eq!(parse_file_reference_trigger("/@src", 5), None);
    assert_eq!(parse_file_reference_trigger("foo@\"bar", 8), None);
    assert_eq!(parse_file_reference_trigger("@foo\"bar", 8), None);
}

#[test]
fn file_reference_format_insertion_files_directories_and_quoted_spaces() {
    use metis::client::{FileReferenceCandidate, FileReferenceKind};

    use super::composer::format_file_reference_insertion;

    assert_eq!(
        format_file_reference_insertion(
            &FileReferenceCandidate {
                path: "src/main.rs".to_owned(),
                kind: FileReferenceKind::File,
            },
            false,
        ),
        "@src/main.rs "
    );
    assert_eq!(
        format_file_reference_insertion(
            &FileReferenceCandidate {
                path: "docs/my file.md".to_owned(),
                kind: FileReferenceKind::File,
            },
            false,
        ),
        "@\"docs/my file.md\" "
    );
    assert_eq!(
        format_file_reference_insertion(
            &FileReferenceCandidate {
                path: "src".to_owned(),
                kind: FileReferenceKind::Directory,
            },
            false,
        ),
        "@src/"
    );
    assert_eq!(
        format_file_reference_insertion(
            &FileReferenceCandidate {
                path: "src/".to_owned(),
                kind: FileReferenceKind::Directory,
            },
            false,
        ),
        "@src/"
    );
    assert_eq!(
        format_file_reference_insertion(
            &FileReferenceCandidate {
                path: "src".to_owned(),
                kind: FileReferenceKind::Directory,
            },
            true,
        ),
        "@\"src/"
    );
    assert_eq!(
        format_file_reference_insertion(
            &FileReferenceCandidate {
                path: "my dir".to_owned(),
                kind: FileReferenceKind::Directory,
            },
            false,
        ),
        "@\"my dir/"
    );
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn file_reference_popover_query_keyboard_directory_drilldown_and_quoted_spaces(
    cx: &mut TestAppContext,
) {
    use metis::client::{FileReferenceCandidate, FileReferenceKind};

    let initial = preview_with_slash_commands(SessionCommandState {
        catalog: CommandCatalogState::Ready(sample_slash_commands()),
        in_flight: Vec::new(),
    });
    let (handle, view, intents) = open_preview_at(cx, initial, 1440., 900.);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let key = session("one");
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let input_focus = composer.read_with(&cx, super::composer::Composer::input_focus);
    let draft_input = input(&view, &cx);
    let recorded_queries: Rc<RefCell<Vec<String>>> = Rc::new(RefCell::new(Vec::new()));
    let queries_for_provider = Rc::clone(&recorded_queries);

    cx.update(|_, cx| {
        composer.update(cx, |composer, _| {
            composer.set_file_reference_provider_for_test(Rc::new(move |_, query, _| {
                queries_for_provider.borrow_mut().push(query.clone());
                let items = match query.as_str() {
                    "sr" => vec![
                        FileReferenceCandidate {
                            path: "README.md".to_owned(),
                            kind: FileReferenceKind::File,
                        },
                        FileReferenceCandidate {
                            path: "src".to_owned(),
                            kind: FileReferenceKind::Directory,
                        },
                    ],
                    "src/" => vec![
                        FileReferenceCandidate {
                            path: "src/nested".to_owned(),
                            kind: FileReferenceKind::Directory,
                        },
                        FileReferenceCandidate {
                            path: "src/main.rs".to_owned(),
                            kind: FileReferenceKind::File,
                        },
                    ],
                    "my" => vec![
                        FileReferenceCandidate {
                            path: "my dir".to_owned(),
                            kind: FileReferenceKind::Directory,
                        },
                        FileReferenceCandidate {
                            path: "my file.md".to_owned(),
                            kind: FileReferenceKind::File,
                        },
                    ],
                    "my dir/" => vec![FileReferenceCandidate {
                        path: "my dir/notes final.md".to_owned(),
                        kind: FileReferenceKind::File,
                    }],
                    "goal-dir" => vec![FileReferenceCandidate {
                        path: "src/goal.rs".to_owned(),
                        kind: FileReferenceKind::File,
                    }],
                    _ => Vec::new(),
                };
                gpui_kit::Task::ready(Ok(items))
            }));
        });
    });

    // 1. Typing `@sr` queries Host and opens popover while keeping focus inside the input.
    set_draft(&mut cx, &view, "@sr", 3..3);
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
        assert!(window.find("composer-file-ref-popover").visible());
        assert!(window.find("composer-file-ref-item:README.md").visible());
        assert!(window.find("composer-file-ref-item:src").visible());
        let dir_node = window.find("composer-file-ref-item:src");
        let dir_label = dir_node.label().expect("directory accessible label");
        assert!(dir_label.contains("src/") && dir_label.contains("Folder"));
        let file_node = window.find("composer-file-ref-item:README.md");
        let file_label = file_node.label().expect("file accessible label");
        assert!(file_label.contains("README.md") && file_label.contains("File"));
    });
    assert_eq!(
        composer.read_with(
            &cx,
            super::composer::Composer::file_ref_selected_candidate_path
        ),
        Some("README.md".to_owned())
    );

    // 2. Down selects `src` directory; Enter drills down into `@src/` and triggers next query.
    cx.update(|window, cx| window.press("down", cx));
    settle(&mut cx);
    assert_eq!(
        composer.read_with(
            &cx,
            super::composer::Composer::file_ref_selected_candidate_path
        ),
        Some("src".to_owned())
    );
    cx.update(|window, cx| window.press("enter", cx));
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "@src/"
    );
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.selected_range()),
        5..5
    );
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
        assert!(
            window.find("composer-file-ref-popover").visible(),
            "directory drill-down must keep popover open for child entries"
        );
        assert!(window.find("composer-file-ref-item:src/nested").visible());
        assert!(window.find("composer-file-ref-item:src/main.rs").visible());
    });
    assert!(
        recorded_queries.borrow().iter().any(|q| q == "src/"),
        "directory drill-down must re-query fileReferences/list with trailing slash"
    );

    // 3. Down to `src/main.rs` and Tab inserts `@src/main.rs `, closes popover, keeps focus.
    cx.update(|window, cx| window.press("down", cx));
    settle(&mut cx);
    cx.update(|window, cx| window.press("tab", cx));
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "@src/main.rs "
    );
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
        assert!(
            window.try_find("composer-file-ref-popover").is_none(),
            "selecting a file must append trailing space and close the popover"
        );
    });

    // 4. Quoted path with spaces: `@"my` drills into `@"my dir/` (quote open) then closes on file.
    set_draft(&mut cx, &view, "Check @\"my", 10..10);
    cx.update(|window, cx| {
        assert!(window.find("composer-file-ref-popover").visible());
        assert!(window.find("composer-file-ref-item:my dir").visible());
        window.click("composer-file-ref-item:my dir", cx);
    });
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "Check @\"my dir/"
    );
    cx.update(|window, cx| {
        assert!(input_focus.is_focused(window));
        assert!(window.find("composer-file-ref-popover").visible());
        assert!(
            window
                .find("composer-file-ref-item:my dir/notes final.md")
                .visible()
        );
        window.press("enter", cx);
    });
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "Check @\"my dir/notes final.md\" "
    );
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
        assert!(window.try_find("composer-file-ref-popover").is_none());
    });

    // 5. Slash command + `@` reference: `/goal @goal-dir` opens file-ref popover and completes first.
    set_draft(&mut cx, &view, "/goal @goal-dir", 15..15);
    cx.update(|window, cx| {
        assert!(window.find("composer-file-ref-popover").visible());
        assert!(window.try_find("composer-command-popover").is_none());
        window.press("enter", cx);
    });
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "/goal @src/goal.rs "
    );
    assert!(
        intents.borrow().is_empty(),
        "Enter while @ popover has a match must complete rather than submit the slash command"
    );
    // Pressing Enter again once the @ popover closed submits the completed slash command.
    cx.update(|window, cx| window.press("enter", cx));
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::ExecuteSlashCommand {
            session: key,
            line: "/goal @src/goal.rs".to_owned(),
            attachments: Vec::new(),
        }]
    );
    intents.borrow_mut().clear();

    // 6. Escape dismisses the `@` popover without clearing draft or closing ReviewRail.
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_some()));
    set_draft(&mut cx, &view, "Inspect @sr", 11..11);
    cx.update(|window, _| {
        assert!(window.find("composer-file-ref-popover").visible());
    });
    cx.update(|window, cx| window.press("escape", cx));
    settle(&mut cx);
    assert_eq!(
        draft_input.read_with(&cx, |input, _| input.value()),
        "Inspect @sr"
    );
    assert!(
        view.read_with(&cx, |view, _| view.review_rail.is_some()),
        "Escape dismissing @ popover must not close an open ReviewRail"
    );
    cx.update(|window, _| {
        assert!(input_focus.is_focused(window));
        assert!(window.try_find("composer-file-ref-popover").is_none());
    });
    // Pressing Escape a second time now propagates to close ReviewRail.
    cx.update(|window, cx| window.press("escape", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_none()));
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn file_reference_popover_states_loading_empty_failed_retry_offline_and_unsupported(
    cx: &mut TestAppContext,
) {
    use std::cell::Cell;

    use metis::{
        client::{ClientError, FileReferenceCandidate, FileReferenceKind},
        session_transport::HostConfigError,
    };
    use serde_json::json;

    use super::composer::FileReferenceState;

    let (handle, view, intents) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    let key = session("one");
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let sample_candidates = vec![FileReferenceCandidate {
        path: "src/main.rs".to_owned(),
        kind: FileReferenceKind::File,
    }];

    // 0. Popover display sanitization strips bidi/format override controls (e.g. RLO).
    let bidi_candidate = FileReferenceCandidate {
        path: "src/\u{202E}evil.rs".to_owned(),
        kind: FileReferenceKind::File,
    };
    cx.update(|_, cx| {
        composer.update(cx, |composer, _| {
            composer.set_file_reference_provider_for_test(Rc::new(move |_, _, _| {
                gpui_kit::Task::ready(Ok(vec![bidi_candidate.clone()]))
            }));
        });
    });
    set_draft(&mut cx, &view, "@evil", 5..5);
    cx.update(|window, _| {
        assert!(
            window
                .find("composer-file-ref-item:src/\u{202E}evil.rs")
                .visible()
        );
        let painted = test_support::texts(window);
        assert!(
            painted.iter().any(|item| item.text() == "src/evil.rs"),
            "bidi override characters must be stripped from popover candidate display; painted={painted:?}"
        );
        assert!(
            !painted.iter().any(|item| item.text().contains('\u{202E}')),
            "raw RLO bidi control must never paint in file-reference popover"
        );
    });
    // Reset to idle before testing the empty-cache Loading state.
    set_draft(&mut cx, &view, "", 0..0);

    // 1. Loading (no cache) renders honest loading status row; stale async response is discarded.
    let (stale_tx, stale_rx) =
        tokio::sync::oneshot::channel::<Result<Vec<FileReferenceCandidate>, HostConfigError>>();
    let stale_rx = Rc::new(RefCell::new(Some(stale_rx)));
    let fresh_candidates = sample_candidates.clone();
    cx.update(|_, cx| {
        composer.update(cx, |composer, _| {
            composer.set_file_reference_provider_for_test(Rc::new(move |_, query, cx| {
                if query == "s" {
                    let rx = stale_rx.borrow_mut().take();
                    cx.spawn(async move |_, _| {
                        rx.expect("oneshot rx")
                            .await
                            .expect("sender resolves stale query")
                    })
                } else {
                    gpui_kit::Task::ready(Ok(fresh_candidates.clone()))
                }
            }));
        });
    });

    set_draft(&mut cx, &view, "@s", 2..2);
    cx.update(|window, _| {
        assert!(window.find("composer-file-ref-popover-loading").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|item| item.text() == "Searching workspace files…")
        );
    });

    // Supersede `@s` with `@sr`, resolve `@sr`, then deliver stale `@s` late.
    set_draft(&mut cx, &view, "@sr", 3..3);
    cx.update(|window, _| {
        assert!(window.find("composer-file-ref-item:src/main.rs").visible());
    });
    let _ = stale_tx.send(Ok(vec![FileReferenceCandidate {
        path: "stale-from-first-query.txt".to_owned(),
        kind: FileReferenceKind::File,
    }]));
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("composer-file-ref-item:src/main.rs").visible());
        assert!(
            window
                .try_find("composer-file-ref-item:stale-from-first-query.txt")
                .is_none(),
            "stale async fileReferences/list response must be discarded"
        );
    });

    // 2. Loading with cached items keeps cached rows visible without flicker.
    cx.update(|_, cx| {
        composer.update(cx, |composer, cx| {
            composer.set_file_reference_state_for_test(
                FileReferenceState::Loading {
                    query: "sr".to_owned(),
                    cached: sample_candidates.clone(),
                },
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(
            window
                .try_find("composer-file-ref-popover-loading")
                .is_none()
        );
        assert!(window.find("composer-file-ref-item:src/main.rs").visible());
    });

    // 3. Ready with empty candidates renders "No matching files" and does not swallow Enter.
    cx.update(|_, cx| {
        composer.update(cx, |composer, _| {
            composer.set_file_reference_provider_for_test(Rc::new(|_, _, _| {
                gpui_kit::Task::ready(Ok(Vec::new()))
            }));
        });
    });
    set_draft(&mut cx, &view, "/goal @zzz", 10..10);
    cx.update(|window, cx| {
        assert!(window.find("composer-file-ref-popover-empty").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|item| item.text() == "No matching files")
        );
        window.press("enter", cx);
    });
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::ExecuteSlashCommand {
            session: key,
            line: "/goal @zzz".to_owned(),
            attachments: Vec::new(),
        }]
    );
    intents.borrow_mut().clear();

    // 4. Failed (no cache) renders bounded error + Retry button that recovers on retry.
    let attempt = Rc::new(Cell::new(0usize));
    let retry_attempt = Rc::clone(&attempt);
    let recovered = sample_candidates.clone();
    cx.update(|_, cx| {
        composer.update(cx, |composer, _| {
            composer.set_file_reference_provider_for_test(Rc::new(move |_, _, _| {
                let current = retry_attempt.get();
                retry_attempt.set(current + 1);
                if current == 0 {
                    gpui_kit::Task::ready(Err(HostConfigError::Client {
                        operation: "fileReferences/list",
                        source: Box::new(ClientError::Remote {
                            code: "internal".to_owned(),
                            message: "workspace index busy".to_owned(),
                            details: json!({}),
                        }),
                    }))
                } else {
                    gpui_kit::Task::ready(Ok(recovered.clone()))
                }
            }));
        });
    });
    set_draft(&mut cx, &view, "@src", 4..4);
    cx.update(|window, cx| {
        assert!(window.find("composer-file-ref-popover-error").visible());
        let retry = window.find("composer-file-ref-popover-retry");
        assert!(retry.visible());
        window.click("composer-file-ref-popover-retry", cx);
    });
    settle(&mut cx);
    assert_eq!(attempt.get(), 2);
    let input_focus = input(&view, &cx).read_with(&cx, gpui_kit::Focusable::focus_handle);
    cx.update(|window, _| {
        assert!(
            input_focus.is_focused(window),
            "clicking Retry must restore keyboard focus to the Composer input"
        );
        assert!(window.try_find("composer-file-ref-popover-error").is_none());
        assert!(window.find("composer-file-ref-item:src/main.rs").visible());
    });

    // 5. Failed with cached items preserves cached rows AND renders inline Retry footer.
    cx.update(|_, cx| {
        composer.update(cx, |composer, cx| {
            composer.set_file_reference_state_for_test(
                FileReferenceState::Failed {
                    query: "src".to_owned(),
                    message: "Search timed out.".to_owned(),
                    cached: sample_candidates.clone(),
                },
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("composer-file-ref-item:src/main.rs").visible());
        assert!(window.find("composer-file-ref-popover-error").visible());
        assert!(window.find("composer-file-ref-popover-retry").visible());
    });

    // 6. Offline shows honest offline notice and disables cached rows.
    let mut offline = preview();
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    cx.update(|window, cx| {
        assert!(window.find("composer-file-ref-popover-offline").visible());
        assert!(
            test_support::texts(window)
                .iter()
                .any(|item| item.text() == "Host is offline — reconnect to search files.")
        );
        assert_eq!(
            window.find("composer-file-ref-item:src/main.rs").disabled(),
            Some(true)
        );
        window.click("composer-file-ref-item:src/main.rs", cx);
    });
    settle(&mut cx);
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "@src"
    );

    // 7. Unsupported endpoint silently hides the popover and does not intercept Escape.
    replace(&mut cx, &view, preview());
    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    assert!(view.read_with(&cx, |view, _| view.review_rail.is_some()));
    cx.update(|_, cx| {
        composer.update(cx, |composer, _| {
            composer.set_file_reference_provider_for_test(Rc::new(|_, _, _| {
                gpui_kit::Task::ready(Err(HostConfigError::Client {
                    operation: "fileReferences/list",
                    source: Box::new(ClientError::Remote {
                        code: "gateway/not-found".to_owned(),
                        message: "Unknown endpoint: fileReferences/list".to_owned(),
                        details: json!({}),
                    }),
                }))
            }));
        });
    });
    set_draft(&mut cx, &view, "@unsup", 6..6);
    assert_eq!(
        composer.read_with(&cx, |composer, _| composer.file_ref_state().cloned()),
        Some(FileReferenceState::Unsupported)
    );
    cx.update(|window, cx| {
        assert!(
            window.try_find("composer-file-ref-popover").is_none(),
            "Unsupported fileReferences/list must silently hide the popover"
        );
        window.press("escape", cx);
    });
    settle(&mut cx);
    assert!(
        view.read_with(&cx, |view, _| view.review_rail.is_none()),
        "Escape must not be intercepted when the file-reference popover is silently hidden"
    );
}

#[gpui_kit::test]
fn file_reference_timeline_renders_distinct_file_and_directory_chips_without_matching_emails(
    cx: &mut TestAppContext,
) {
    let mut projection = preview();
    projection.sessions[0].items = Rc::new(vec![
        TimelineItem::User {
            id: "u-refs".to_owned(),
            text: Rc::from(
                "Compare @src/main.rs with @\"docs/my file.md\" inside @packages/metis-host/ and @\"docs/api specs/\" (cc alice@example.com and bare @ and @\"unclosed ref)",
            ),
            attachments: Vec::new(),
        },
        TimelineItem::User {
            id: "u-email-only".to_owned(),
            text: Rc::from("Reach out to alice@example.com or bare @ and @\"\" without refs"),
            attachments: Vec::new(),
        },
        TimelineItem::User {
            id: "u-bidi".to_owned(),
            text: Rc::from("Inspect @src/\u{202E}secret.rs"),
            attachments: Vec::new(),
        },
    ]);
    projection.sessions[0].turns = Rc::new(Vec::new());

    let (handle, _view, _) = open_preview_at(cx, projection, 1440., 900.);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| window.activate_window());
    settle(&mut cx);

    cx.update(|window, _| {
        assert!(window.find("user-file-refs:u-refs").visible());
        assert!(window.find("user-file-ref-file:u-refs:0").visible());
        assert!(window.find("user-file-ref-file:u-refs:1").visible());
        assert!(window.find("user-file-ref-dir:u-refs:2").visible());
        assert!(window.find("user-file-ref-dir:u-refs:3").visible());
        assert!(
            window.try_find("user-file-ref-file:u-refs:4").is_none()
                && window.try_find("user-file-ref-dir:u-refs:4").is_none(),
            "emails, bare `@`, and unclosed quotes must not emit extra chips"
        );

        assert!(window.find("user-message-u-email-only").visible());
        assert!(window.find("user-message-text-u-email-only").visible());
        assert!(
            window.try_find("user-file-refs:u-email-only").is_none(),
            "plain user messages with only emails/bare `@` must not render a chip strip"
        );

        assert!(window.find("user-file-ref-file:u-bidi:0").visible());

        let painted = test_support::texts(window);
        for (chip_id, expected_label) in [
            ("user-file-ref-file:u-refs:0", "@src/main.rs"),
            ("user-file-ref-file:u-refs:1", "@docs/my file.md"),
            ("user-file-ref-dir:u-refs:2", "@packages/metis-host/"),
            ("user-file-ref-dir:u-refs:3", "@docs/api specs/"),
            ("user-file-ref-file:u-bidi:0", "@src/secret.rs"),
        ] {
            let found = painted.iter().any(|text| {
                text.text() == expected_label
                    && text
                        .path()
                        .iter()
                        .any(|id| format!("{id:?}").contains(chip_id))
            });
            assert!(
                found,
                "expected chip {chip_id} to paint {expected_label:?}; painted={painted:?}"
            );
        }
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn review_rail_diff_budget_fallback_untracked_truncated_binary_and_copy_path(
    cx: &mut TestAppContext,
) {
    use metis::{
        client::{GitDiffFileResponse, GitStatusEntry},
        session_transport::{WorkspaceDiffMode, WorkspaceDiffOverview},
    };

    let (handle, view, intents) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    let request_id = match intents.borrow().as_slice() {
        [SessionIntent::GitDiff { request_id, .. }] => *request_id,
        intents => panic!("expected one Worktree diff request, got {intents:?}"),
    };

    let review = view.read_with(&cx, |view, _| {
        view.review_rail
            .as_ref()
            .expect("ReviewRail")
            .review
            .clone()
    });
    let overview = WorkspaceDiffOverview {
        mode: WorkspaceDiffMode::BudgetFallback {
            limit_bytes: 524_288,
            actual_bytes: None,
        },
        entries: vec![
            GitStatusEntry {
                path: "notes/new_file.rs".to_owned(),
                index_status: '?',
                worktree_status: '?',
                orig_path: None,
            },
            GitStatusEntry {
                path: "src/alpha_huge.rs".to_owned(),
                index_status: ' ',
                worktree_status: 'M',
                orig_path: None,
            },
            GitStatusEntry {
                path: "assets/logo.bin".to_owned(),
                index_status: '?',
                worktree_status: '?',
                orig_path: None,
            },
            GitStatusEntry {
                path: "src/zeta_broken.rs".to_owned(),
                index_status: ' ',
                worktree_status: 'M',
                orig_path: None,
            },
        ],
    };

    let auto_fetch = cx.update(|_, cx| {
        review.update(cx, |review, cx| {
            review.complete_overview(request_id, Ok(overview), cx)
        })
    });
    assert_eq!(auto_fetch.as_deref(), Some("src/alpha_huge.rs"));
    settle(&mut cx);

    // 1. Budget fallback banner renders (NOT "Diff unavailable"), summary counts include untracked,
    //    untracked badges render, and the initial selected file starts in Loading state.
    let ordered_paths: Vec<String> = review.read_with(&cx, |review, _| {
        assert_eq!(
            review.budget_fallback(),
            Some(BudgetFallbackMeta {
                limit_bytes: 524_288
            })
        );
        assert!(matches!(
            review.file_load_state("src/alpha_huge.rs"),
            FileDiffLoadState::Loading
        ));
        review.entries().iter().map(|e| e.path.clone()).collect()
    });
    assert_eq!(
        ordered_paths,
        vec![
            "src/alpha_huge.rs",
            "src/zeta_broken.rs",
            "assets/logo.bin",
            "notes/new_file.rs",
        ]
    );
    cx.update(|window, _| {
        assert!(window.find("review-rail-budget-banner").visible());
        assert!(window.try_find("worktree-diff-error").is_none());
        assert!(window.find("worktree-diff-file-loading").visible());

        let banner_texts = texts_within(window, "review-rail-budget-banner").join(" ");
        assert!(
            banner_texts.contains("512 KiB"),
            "budget banner must state 512 KiB limit: {banner_texts:?}"
        );
        assert_eq!(
            label_text_in(window, "review-rail-summary").as_deref(),
            Some("Worktree · 4 files (2 untracked)")
        );
        assert_eq!(
            label_text_in(window, "review-file-2-untracked").as_deref(),
            Some("Untracked")
        );
        assert_eq!(
            label_text_in(window, "review-file-3-untracked").as_deref(),
            Some("Untracked")
        );
        assert!(
            !test_support::texts(window)
                .iter()
                .any(|item| item.text().contains("Diff unavailable")),
            "budget fallback must never collapse ReviewRail into Diff unavailable"
        );
    });

    // 2. Tracked oversized file transitions Loading -> Loaded(Patch { truncated: true }) with
    //    truncated banner + Copy path -> clipboard write + "Path copied" feedback.
    let truncated_tracked_patch = concat!(
        "diff --git a/src/alpha_huge.rs b/src/alpha_huge.rs\n",
        "index 1111111..2222222 100644\n",
        "--- a/src/alpha_huge.rs\n",
        "+++ b/src/alpha_huge.rs\n",
        "@@ -1 +1 @@\n",
        "-const OLD: usize = 1;\n",
        "+const NEW: usize = 2;\n",
    );
    cx.update(|_, cx| {
        review.update(cx, |review, cx| {
            review.complete_file_diff(
                request_id,
                "src/alpha_huge.rs",
                Ok(GitDiffFileResponse {
                    patch: truncated_tracked_patch.to_owned(),
                    truncated: true,
                    binary: false,
                    untracked: false,
                    total_bytes: Some(786_432),
                    limit_bytes: Some(524_288),
                }),
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.find("worktree-diff-truncated-banner").visible());
        assert!(window.find("worktree-diff-content").visible());
        assert!(window.find("review-copy-path").visible());
        assert!(window.try_find("review-copy-path-feedback").is_none());
        let banner_text = texts_within(window, "worktree-diff-truncated-banner").join(" ");
        assert!(
            banner_text.contains("512 KiB") && banner_text.contains("768 KiB"),
            "truncated banner must report limit and total file size: {banner_text:?}"
        );
        assert!(
            window
                .find("review-copy-path")
                .label()
                .is_some_and(|label| label.contains("Copy path")),
            "truncated banner must show Copy path button"
        );
        window.click("review-copy-path", cx);
    });
    settle(&mut cx);
    let copied = cx.update(|_, cx| cx.read_from_clipboard().and_then(|item| item.text()));
    assert_eq!(copied.as_deref(), Some("src/alpha_huge.rs"));
    cx.update(|window, _| {
        assert_eq!(
            label_text_in(window, "review-copy-path-feedback").as_deref(),
            Some("Path copied")
        );
    });

    // 3. Selecting untracked text file transitions Loading -> Loaded(Patch { truncated: true, untracked: true }),
    //    showing Untracked badge, truncated banner, and Copy path.
    cx.update(|window, cx| window.click("review-file-3", cx));
    settle(&mut cx);
    review.read_with(&cx, |review, _| {
        assert_eq!(review.selected_path(), Some("notes/new_file.rs"));
        assert!(matches!(
            review.file_load_state("notes/new_file.rs"),
            FileDiffLoadState::Loading
        ));
    });
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-file-loading").visible());
    });
    let truncated_untracked_patch = concat!(
        "diff --git a/notes/new_file.rs b/notes/new_file.rs\n",
        "new file mode 100644\n",
        "--- /dev/null\n",
        "+++ b/notes/new_file.rs\n",
        "@@ -0,0 +1,2 @@\n",
        "+pub fn added_one() {}\n",
        "+pub fn added_two() {}\n",
    );
    cx.update(|_, cx| {
        review.update(cx, |review, cx| {
            review.complete_file_diff(
                request_id,
                "notes/new_file.rs",
                Ok(GitDiffFileResponse {
                    patch: truncated_untracked_patch.to_owned(),
                    truncated: true,
                    binary: false,
                    untracked: true,
                    total_bytes: Some(614_400),
                    limit_bytes: Some(524_288),
                }),
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.find("worktree-diff-truncated-banner").visible());
        assert_eq!(
            label_text_in(window, "worktree-diff-untracked-badge").as_deref(),
            Some("Untracked")
        );
        assert!(window.find("worktree-diff-content").visible());
        assert!(window.try_find("review-copy-path-feedback").is_none());
        window.click("review-copy-path", cx);
    });
    settle(&mut cx);
    let copied = cx.update(|_, cx| cx.read_from_clipboard().and_then(|item| item.text()));
    assert_eq!(copied.as_deref(), Some("notes/new_file.rs"));
    cx.update(|window, _| {
        assert_eq!(
            label_text_in(window, "review-copy-path-feedback").as_deref(),
            Some("Path copied")
        );
    });

    // 4. Selecting untracked binary file transitions Loading -> Binary panel with byte size + Copy path.
    cx.update(|window, cx| window.click("review-file-2", cx));
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-file-loading").visible());
    });
    cx.update(|_, cx| {
        review.update(cx, |review, cx| {
            review.complete_file_diff(
                request_id,
                "assets/logo.bin",
                Ok(GitDiffFileResponse {
                    patch: String::new(),
                    truncated: false,
                    binary: true,
                    untracked: true,
                    total_bytes: Some(12_288),
                    limit_bytes: Some(524_288),
                }),
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.find("worktree-diff-binary").visible());
        let binary_text = texts_within(window, "worktree-diff-binary").join(" ");
        assert!(
            binary_text.contains("Untracked binary file")
                && binary_text.contains("assets/logo.bin · 12 KiB"),
            "binary panel must include title and path + byte size: {binary_text:?}"
        );
        assert!(
            window
                .find("review-copy-path")
                .label()
                .is_some_and(|label| label.contains("Copy path")),
            "binary panel must expose Copy path button"
        );
        window.click("review-copy-path", cx);
    });
    settle(&mut cx);
    let copied = cx.update(|_, cx| cx.read_from_clipboard().and_then(|item| item.text()));
    assert_eq!(copied.as_deref(), Some("assets/logo.bin"));
    cx.update(|window, _| {
        assert_eq!(
            label_text_in(window, "review-copy-path-feedback").as_deref(),
            Some("Path copied")
        );
    });

    // 5. Selecting a failing file renders isolated per-file error with Retry button, and Retry
    //    re-enters Loading without discarding other cached files.
    cx.update(|window, cx| window.click("review-file-1", cx));
    settle(&mut cx);
    cx.update(|_, cx| {
        review.update(cx, |review, cx| {
            review.complete_file_diff(
                request_id,
                "src/zeta_broken.rs",
                Err("Host git/diff timed out for src/zeta_broken.rs.".to_owned()),
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, cx| {
        assert!(window.find("worktree-diff-file-error").visible());
        let error_text = texts_within(window, "worktree-diff-file-error").join(" ");
        assert!(
            error_text.contains("Host git/diff timed out"),
            "file error panel must explain failure: {error_text:?}"
        );
        let retry_btn = window.find("review-file-retry");
        assert!(retry_btn.visible());
        assert!(
            retry_btn
                .label()
                .is_some_and(|label| label.contains("Retry")),
            "file error panel must render Retry button"
        );
        window.click("review-file-retry", cx);
    });
    settle(&mut cx);
    review.read_with(&cx, |review, _| {
        assert!(matches!(
            review.file_load_state("src/zeta_broken.rs"),
            FileDiffLoadState::Loading
        ));
        assert!(matches!(
            review.file_load_state("assets/logo.bin"),
            FileDiffLoadState::Loaded(LoadedFileDiff::Binary { .. })
        ));
    });
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-file-loading").visible());
    });
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn review_rail_full_patch_includes_untracked_files_without_hiding_them(cx: &mut TestAppContext) {
    use metis::{
        client::{GitDiffFileResponse, GitStatusEntry},
        session_transport::{WorkspaceDiffMode, WorkspaceDiffOverview},
    };

    let (handle, view, intents) = open_preview_at(cx, preview(), 1440., 900.);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    cx.update(|window, cx| window.click("worktree-diff", cx));
    settle(&mut cx);
    let request_id = match intents.borrow().as_slice() {
        [SessionIntent::GitDiff { request_id, .. }] => *request_id,
        intents => panic!("expected one Worktree diff request, got {intents:?}"),
    };

    let review = view.read_with(&cx, |view, _| {
        view.review_rail
            .as_ref()
            .expect("ReviewRail")
            .review
            .clone()
    });
    let overview = WorkspaceDiffOverview {
        mode: WorkspaceDiffMode::FullPatch(String::new()),
        entries: vec![
            GitStatusEntry {
                path: "new_a.rs".to_owned(),
                index_status: '?',
                worktree_status: '?',
                orig_path: None,
            },
            GitStatusEntry {
                path: "new_b.bin".to_owned(),
                index_status: '?',
                worktree_status: '?',
                orig_path: None,
            },
        ],
    };

    let auto_fetch = cx.update(|_, cx| {
        review.update(cx, |review, cx| {
            review.complete_overview(request_id, Ok(overview), cx)
        })
    });
    assert_eq!(auto_fetch.as_deref(), Some("new_a.rs"));
    settle(&mut cx);

    cx.update(|window, _| {
        assert!(window.try_find("review-rail-budget-banner").is_none());
        assert!(window.try_find("worktree-diff-empty").is_none());
        assert!(window.find("worktree-diff-file-loading").visible());
        assert_eq!(
            label_text_in(window, "review-rail-summary").as_deref(),
            Some("Worktree · 2 files (2 untracked)")
        );
        assert_eq!(
            label_text_in(window, "review-file-0-path").as_deref(),
            Some("new_a.rs")
        );
        assert_eq!(
            label_text_in(window, "review-file-0-untracked").as_deref(),
            Some("Untracked")
        );
        assert_eq!(
            label_text_in(window, "review-file-1-path").as_deref(),
            Some("new_b.bin")
        );
        assert_eq!(
            label_text_in(window, "review-file-1-untracked").as_deref(),
            Some("Untracked")
        );
        let all_texts = test_support::texts(window);
        assert!(
            !all_texts.iter().any(|item| {
                item.text().contains("No tracked file changes")
                    || item.text().contains("No file changes")
            }),
            "untracked-only workspace must never say No tracked file changes / No file changes"
        );
    });

    let synthesized_patch = concat!(
        "diff --git a/new_a.rs b/new_a.rs\n",
        "new file mode 100644\n",
        "--- /dev/null\n",
        "+++ b/new_a.rs\n",
        "@@ -0,0 +1,2 @@\n",
        "+pub fn greet() {}\n",
        "+pub fn farewell() {}\n",
    );
    cx.update(|_, cx| {
        review.update(cx, |review, cx| {
            review.complete_file_diff(
                request_id,
                "new_a.rs",
                Ok(GitDiffFileResponse {
                    patch: synthesized_patch.to_owned(),
                    truncated: false,
                    binary: false,
                    untracked: true,
                    total_bytes: Some(39),
                    limit_bytes: Some(524_288),
                }),
                cx,
            );
        });
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        assert!(window.find("worktree-diff-content").visible());
        assert!(window.try_find("worktree-diff-truncated-banner").is_none());
        assert_eq!(
            label_text_in(window, "worktree-diff-untracked-badge").as_deref(),
            Some("Untracked")
        );
        let mut file = window.within(("diff-file", 0_usize));
        assert!(
            file.find("collapse-file")
                .label()
                .is_some_and(|label| label.contains("new_a.rs"))
        );
        assert_eq!(
            file.within(("new", 0_usize)).find("source").label(),
            Some("pub fn greet() {}")
        );
        window.click("review-file-1", cx);
    });
    settle(&mut cx);

    cx.update(|_, cx| {
        review.update(cx, |review, cx| {
            review.complete_file_diff(
                request_id,
                "new_b.bin",
                Ok(GitDiffFileResponse {
                    patch: String::new(),
                    truncated: false,
                    binary: true,
                    untracked: true,
                    total_bytes: Some(256),
                    limit_bytes: Some(524_288),
                }),
                cx,
            );
        });
    });
    settle(&mut cx);
    cx.update(|window, _| {
        assert!(window.find("worktree-diff-binary").visible());
        let binary_text = texts_within(window, "worktree-diff-binary").join(" ");
        assert!(
            binary_text.contains("Untracked binary file")
                && binary_text.contains("new_b.bin · 256 B"),
            "expected untracked binary metadata for new_b.bin, got {binary_text:?}"
        );
    });
}

fn sample_work_item(
    id: &str,
    state: &str,
    title: &str,
    priority: Option<&str>,
    lease_session_id: Option<&str>,
) -> super::work_bridge::WorkItemSummary {
    super::work_bridge::WorkItemSummary {
        id: id.to_owned(),
        space_id: "sp-alpha".to_owned(),
        kind: "task".to_owned(),
        parent_id: None,
        batch_id: None,
        state: state.to_owned(),
        title: title.to_owned(),
        priority: priority.map(str::to_owned),
        review_policy: "human".to_owned(),
        blocked_by: Vec::new(),
        child_count: 0,
        child_done_count: 0,
        updated_at: "2026-12-08T16:00:00Z".to_owned(),
        lease_session_id: lease_session_id.map(str::to_owned),
        how_to_experience: None,
    }
}

fn sample_work_snapshot(bound_session_id: Option<&str>) -> super::work_bridge::WorkSpaceSnapshot {
    let space = super::work_bridge::WorkSpaceSummary {
        id: "sp-alpha".to_owned(),
        kind: "git".to_owned(),
        name: "alpha".to_owned(),
        root_path: Some("/work/alpha".to_owned()),
        git_branch: Some("main".to_owned()),
    };
    let done = sample_work_item("W-4", "done", "Archive old telemetry", None, None);
    super::work_bridge::WorkSpaceSnapshot {
        spaces: vec![space.clone()],
        active_space: Some(space),
        items: vec![
            sample_work_item("W-2", "inbox", "Triage cache miss report", Some("p2"), None),
            sample_work_item("W-1", "review", "Review auth migration", Some("p1"), None),
            sample_work_item(
                "W-3",
                "in_progress",
                "Wire Work view",
                Some("p1"),
                bound_session_id,
            ),
            done.clone(),
        ],
        recent_done: vec![done],
        batches: Vec::new(),
        counts: super::work_bridge::WorkCounts {
            review: 1,
            inbox: 1,
            in_progress: 1,
            done: 1,
            ..Default::default()
        },
        latest_seq: 12,
        selected_detail: None,
        connection_state: super::work_bridge::WorkConnectionState::Live,
    }
}

#[gpui_kit::test]
fn work_view_opens_work_item_participates_in_back_forward_and_preserves_session(
    cx: &mut TestAppContext,
) {
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let commands = Rc::new(RefCell::new(
        Vec::<super::work_bridge::WorkSyncCommand>::new(),
    ));
    let commands_cb = Rc::clone(&commands);
    let snapshot = sample_work_snapshot(Some("one"));
    let detail_summary = snapshot
        .items
        .iter()
        .find(|item| item.id == "W-3")
        .cloned()
        .expect("W-3 summary");

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_work_command_handler_for_test(Rc::new(move |cmd| {
                commands_cb.borrow_mut().push(cmd);
            }));
            view.set_work_snapshot_for_test(snapshot, cx);
        });
    });
    settle(&mut cx);

    cx.update(|window, _| {
        assert!(window.find("work-view-bound-pill-W-3").visible());
    });

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.handle_work_view_event_for_test(
                WorkViewEvent::SelectSidebarMode(SidebarMode::Work),
                window,
                cx,
            );
            view.handle_work_view_event_for_test(
                WorkViewEvent::OpenWorkItem("W-3".to_owned()),
                window,
                cx,
            );
            view.set_work_detail_for_test(
                Some(super::work_bridge::WorkItemDetail {
                    summary: detail_summary,
                    why: "Expose ledger state inside Workbench.".to_owned(),
                    goal: "Render Work items in document flow.".to_owned(),
                    ..Default::default()
                }),
                cx,
            );
        });
    });
    settle(&mut cx);

    assert_eq!(
        view.read_with(&cx, |view, _| view.sidebar_mode()),
        SidebarMode::Work
    );
    assert_eq!(
        view.read_with(&cx, |view, _| view.current_main_view()),
        Some(MainView::WorkItem {
            item_id: "W-3".to_owned(),
        })
    );
    assert!(
        commands
            .borrow()
            .contains(&super::work_bridge::WorkSyncCommand::SelectDetail(Some(
                "W-3".to_owned()
            ),))
    );
    cx.update(|window, _| {
        assert!(window.find("work-view-sidebar").visible());
    });

    let went_back =
        cx.update(|window, cx| view.update(cx, |view, cx| view.navigate_back(window, cx)));
    settle(&mut cx);
    assert!(went_back);
    assert_eq!(
        view.read_with(&cx, |view, _| view.current_main_view()),
        Some(MainView::Session(session("one")))
    );

    let went_forward =
        cx.update(|window, cx| view.update(cx, |view, cx| view.navigate_forward(window, cx)));
    settle(&mut cx);
    assert!(went_forward);
    assert_eq!(
        view.read_with(&cx, |view, _| view.current_main_view()),
        Some(MainView::WorkItem {
            item_id: "W-3".to_owned(),
        })
    );
}

fn sample_cold_question_catalog() -> (
    metis::client::SessionSummary,
    metis::client::WorkspaceSnapshot,
) {
    use metis::client::{SessionPendingInput, SessionSummary, WorkspaceRecord, WorkspaceSnapshot};

    let summary = SessionSummary {
        session_id: "s-cold-q".to_owned(),
        updated_at: 42,
        running: true,
        agent_available: false,
        blank: false,
        cwd: Some("/work/alpha".to_owned()),
        parent_session_id: None,
        origin: None,
        format_status: None,
        title: Some("Cold Question Session".to_owned()),
        projections: None,
        pending_input: vec![SessionPendingInput::Question],
    };
    let workspaces = WorkspaceSnapshot {
        items: vec![WorkspaceRecord {
            id: "ws-1".to_owned(),
            title: "Alpha".to_owned(),
            path: "/work/alpha".to_owned(),
            session_ids: vec!["s-cold-q".to_owned()],
            created_at: "2026-12-08T16:00:00Z".to_owned(),
            updated_at: "2026-12-08T16:00:00Z".to_owned(),
        }],
        archived_session_ids: Vec::new(),
        pinned_session_ids: Vec::new(),
    };
    (summary, workspaces)
}

#[gpui_kit::test]
fn needs_you_aggregates_immediate_and_work_decisions_and_jumps_to_session(cx: &mut TestAppContext) {
    use super::work_view::ImmediateAttentionKind;
    use metis::client::WorkspaceFollowEvent;

    let mut projection = pending_preview();
    projection.sessions[1].execution = ExecutionState::Failed;
    rehome_on_host(&mut projection.sessions[0], "local", "ws-1", "/work/alpha");
    rehome_on_host(&mut projection.sessions[1], "local", "ws-1", "/work/alpha");

    let (handle, view, _) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let catalog_actions = Rc::new(RefCell::new(Vec::<super::TestCatalogAction>::new()));
    let catalog_actions_cb = Rc::clone(&catalog_actions);
    let (cold_summary, workspaces) = sample_cold_question_catalog();

    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.set_catalog_action_handler_for_test(Some(Rc::new(RefCell::new(move |action| {
                catalog_actions_cb.borrow_mut().push(action);
                true
            }))));
            view.update_catalog_for_test(
                |catalog| {
                    catalog.apply_session_list(vec![cold_summary]);
                    catalog.apply_workspace_event(WorkspaceFollowEvent::Baseline(workspaces));
                },
                cx,
            );
            view.set_work_snapshot_for_test(sample_work_snapshot(Some("one")), cx);
        });
    });
    settle(&mut cx);

    let needs_you = view.read_with(&cx, |view, _| view.needs_you_snapshot());
    let immediate: Vec<(&str, ImmediateAttentionKind)> = needs_you
        .immediate
        .iter()
        .map(|item| (item.session_id.as_str(), item.kind))
        .collect();
    assert_eq!(
        immediate,
        vec![
            ("one", ImmediateAttentionKind::Approval),
            ("s-cold-q", ImmediateAttentionKind::Question),
            ("two", ImmediateAttentionKind::Failed),
        ]
    );
    let decisions: Vec<(&str, &str)> = needs_you
        .work_decisions
        .iter()
        .map(|item| (item.item_id.as_str(), item.state.as_str()))
        .collect();
    assert_eq!(decisions, vec![("W-1", "review"), ("W-2", "inbox")]);
    assert_eq!(needs_you.total_count(), 5);

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.handle_work_view_event_for_test(
                WorkViewEvent::SelectSidebarMode(SidebarMode::Work),
                window,
                cx,
            );
            view.handle_work_view_event_for_test(
                WorkViewEvent::JumpToAttentionSession("two".to_owned()),
                window,
                cx,
            );
        });
    });
    settle(&mut cx);

    assert_eq!(
        view.read_with(&cx, |view, _| view.sidebar_mode()),
        SidebarMode::Sessions
    );
    let selected_id = view.read_with(&cx, |view, _| match view.current_main_view() {
        Some(MainView::Session(key)) => Some(key.session_id),
        _ => None,
    });
    assert_eq!(selected_id.as_deref(), Some("two"));

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.handle_work_view_event_for_test(
                WorkViewEvent::SelectSidebarMode(SidebarMode::Work),
                window,
                cx,
            );
            view.handle_work_view_event_for_test(
                WorkViewEvent::JumpToAttentionSession("s-cold-q".to_owned()),
                window,
                cx,
            );
        });
    });
    settle(&mut cx);
    assert_eq!(
        view.read_with(&cx, |view, _| view.sidebar_mode()),
        SidebarMode::Sessions
    );
    assert_eq!(
        catalog_actions.borrow().as_slice(),
        &[super::TestCatalogAction::OpenOrAttach {
            session_id: "s-cold-q".to_owned(),
            workspace_id: Some("ws-1".to_owned()),
        }]
    );
}

#[gpui_kit::test]
fn work_view_start_investigation_prefills_draft_without_auto_sending(cx: &mut TestAppContext) {
    let mut projection = preview();
    rehome_on_host(&mut projection.sessions[0], "local", "ws-1", "/work/alpha");
    let expected_session = projection.sessions[0].key.clone();
    let (handle, view, intents) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            view.set_work_snapshot_for_test(sample_work_snapshot(Some("one")), cx);
            view.handle_work_view_event_for_test(
                WorkViewEvent::SelectSidebarMode(SidebarMode::Work),
                window,
                cx,
            );
            view.handle_work_view_event_for_test(
                WorkViewEvent::OpenWorkItem("W-4".to_owned()),
                window,
                cx,
            );
            view.handle_work_view_event_for_test(
                WorkViewEvent::StartInvestigation {
                    item_id: "W-4".to_owned(),
                    title: "Archive old telemetry".to_owned(),
                    space_root: Some("/work/alpha".to_owned()),
                },
                window,
                cx,
            );
        });
    });
    settle(&mut cx);

    assert_eq!(
        view.read_with(&cx, |view, _| view.sidebar_mode()),
        SidebarMode::Sessions
    );
    assert_eq!(
        view.read_with(&cx, |view, _| view.current_main_view()),
        Some(MainView::Session(expected_session))
    );
    let draft = input(&view, &cx).read_with(&cx, |input, _| input.value());
    assert!(
        draft.contains("W-4")
            && draft.contains("Archive old telemetry")
            && draft.contains("work_get"),
        "expected investigation draft referencing W-4, got {draft:?}"
    );
    assert!(
        intents.borrow().is_empty(),
        "StartInvestigation must prefill the draft without auto-sending: {:?}",
        intents.borrow()
    );
}

#[gpui_kit::test]
fn work_sync_async_events_do_not_steal_focus_or_selection(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    set_draft(&mut cx, &view, "in-progress draft", 0..5);
    let input_focus = input(&view, &cx).read_with(&cx, gpui_kit::Focusable::focus_handle);
    assert!(cx.update(|window, _| input_focus.is_focused(window)));

    let mut incoming = sample_work_snapshot(Some("one"));
    incoming.latest_seq = 99;
    cx.update(|_, cx| {
        view.update(cx, |view, cx| {
            view.apply_work_sync_event_for_test(
                super::work_bridge::WorkSyncEvent::Snapshot(Box::new(incoming)),
                cx,
            );
        });
    });
    settle(&mut cx);

    assert_eq!(
        view.read_with(&cx, |view, _| view.sidebar_mode()),
        SidebarMode::Sessions
    );
    assert_eq!(
        view.read_with(&cx, |view, _| view.current_main_view()),
        Some(MainView::Session(session("one")))
    );
    assert_eq!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "in-progress draft"
    );
    assert!(
        cx.update(|window, _| input_focus.is_focused(window)),
        "async WorkSyncEvent::Snapshot must not steal composer focus"
    );
    let decision_ids: Vec<String> = view
        .read_with(&cx, |view, _| view.needs_you_snapshot())
        .work_decisions
        .into_iter()
        .map(|item| item.item_id)
        .collect();
    assert_eq!(decision_ids, vec!["W-1".to_owned(), "W-2".to_owned()]);
}

#[gpui_kit::test]
fn startup_restore_draft_survives_projection_before_session_list(cx: &mut TestAppContext) {
    use super::restore_state::{RestoreStateStore, WorkbenchRestoreState};
    use std::time::{Duration, UNIX_EPOCH};

    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    settle(&mut cx);

    let dir = std::env::temp_dir().join(format!(
        "metis-startup-restore-guard-{}",
        std::process::id()
    ));
    let _ = std::fs::create_dir_all(&dir);
    let store = RestoreStateStore::from_state_root(
        &dir,
        Rc::new(|| UNIX_EPOCH + Duration::from_secs(1_700_000_000)),
    );
    let mut restored = WorkbenchRestoreState {
        selected_session_id: Some("cold-restored".to_owned()),
        ..WorkbenchRestoreState::default()
    };
    restored
        .drafts
        .insert("cold-restored".to_owned(), "keep restored draft".to_owned());
    store.save(&restored).expect("save restore state");

    cx.update(|_, cx| {
        view.update(cx, |view, _| view.seed_restore_state(store));
    });
    let mut other_projection = preview();
    other_projection.sessions.truncate(1);
    replace(&mut cx, &view, other_projection);

    let preserved = view.read_with(&cx, |view, _| {
        view.preserved_drafts.get("cold-restored").cloned()
    });
    assert_eq!(preserved.as_deref(), Some("keep restored draft"));
    let _ = std::fs::remove_dir_all(&dir);
}

#[path = "review_tests.rs"]
mod review_tests;
