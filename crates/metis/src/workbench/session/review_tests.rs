use super::*;

#[gpui_kit::test]
fn deleted_session_falls_back_prunes_native_state_and_cannot_emit_old_effects(
    cx: &mut TestAppContext,
) {
    let (handle, view, intents) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
    });
    settle(&mut cx);
    set_draft(&mut cx, &view, "second draft", 0..3);
    let second_input = input(&view, &cx).downgrade();
    let second_scroller = scroller(&view, &cx).downgrade();

    let mut running = preview();
    running.sessions[1].execution = ExecutionState::Running;
    replace(&mut cx, &view, running);
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);
    assert_eq!(intents.borrow().len(), 1, "fixture emits one Queue intent");

    let mut remaining = preview();
    remaining.sessions.remove(1);
    remaining.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, remaining);
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.controller
                .as_ref()
                .and_then(MainViewController::current_session)
                .cloned()
        }),
        Some(session("one"))
    );
    assert_ne!(
        input(&view, &cx).read_with(&cx, |input, _| input.value()),
        "second draft"
    );
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.timeline
                .as_ref()
                .expect("Timeline")
                .read_with(&cx, |timeline, _| timeline.retained_session_count())
        }),
        1
    );
    assert_eq!(
        view.read_with(&cx, |view, _| {
            view.composer
                .as_ref()
                .expect("Composer")
                .read_with(&cx, |composer, _| composer.retained_session_count())
        }),
        1
    );
    assert!(
        view.read_with(&cx, |view, _| {
            view.controller
                .as_ref()
                .unwrap()
                .navigation
                .session_local(&session("two"))
                .is_none()
        }),
        "deleted Session local state must be pruned"
    );
    cx.update(|window, cx| window.click("composer-submit", cx));
    settle(&mut cx);
    assert_eq!(
        intents.borrow().len(),
        1,
        "Offline cannot emit an old effect"
    );
    assert!(
        second_input.upgrade().is_none(),
        "deleted Textarea was released"
    );
    assert!(
        second_scroller.upgrade().is_none(),
        "deleted MessageScroller was released"
    );

    replace(&mut cx, &view, WorkbenchProjection::default());
    assert!(view.read_with(&cx, |view, _| view.controller.is_none()));
    assert!(view.read_with(&cx, |view, _| view.timeline.is_none()));
    assert!(view.read_with(&cx, |view, _| view.composer.is_none()));
    cx.update(|window, _| assert!(window.try_find("composer-submit").is_none()));
}

#[gpui_kit::test]
fn stale_or_deleted_approval_closure_is_revalidated_before_recording(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let call = ToolCallKey::new(session("one"), "call-1");

    let mut stale = pending_preview();
    stale.sessions[0].generation = 2;
    let TimelineItem::Tool(tool) = &mut Rc::make_mut(&mut stale.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    tool.approval = ApprovalState::Stale;
    replace(&mut cx, &view, stale);
    composer.update(&mut cx, |composer, cx| {
        composer.decide(call.clone(), ApprovalDecision::AllowOnce, 2, cx);
    });
    assert!(
        intents.borrow().is_empty(),
        "stale closure emitted an effect"
    );

    let mut deleted = pending_preview();
    deleted.sessions[0].generation = 3;
    Rc::make_mut(&mut deleted.sessions[0].items).remove(2);
    replace(&mut cx, &view, deleted);
    composer.update(&mut cx, |composer, cx| {
        composer.decide(call.clone(), ApprovalDecision::AllowOnce, 3, cx);
    });
    assert!(
        intents.borrow().is_empty(),
        "deleted call emitted an effect"
    );

    let mut offline = pending_preview();
    offline.sessions[0].connection = ConnectionState::Offline;
    offline.sessions[0].generation = 4;
    replace(&mut cx, &view, offline);
    composer.update(&mut cx, |composer, cx| {
        composer.decide(call.clone(), ApprovalDecision::AllowOnce, 4, cx);
    });
    assert!(
        intents.borrow().is_empty(),
        "Offline closure emitted an effect"
    );

    let mut current = pending_preview();
    current.sessions[0].generation = 5;
    replace(&mut cx, &view, current);
    composer.update(&mut cx, |composer, cx| {
        composer.decide(call.clone(), ApprovalDecision::AllowOnce, 5, cx);
    });
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::Approval {
            call,
            decision: ApprovalDecision::AllowOnce,
            generation: 5,
        }]
    );
}

#[gpui_kit::test]
fn approval_decision_revalidates_generation_call_identity_and_submission(cx: &mut TestAppContext) {
    let (handle, view, intents) = open_preview(cx, pending_preview());
    let mut cx = visual(handle, cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .expect("Composer");
    let call = ToolCallKey::new(session("one"), "call-1");
    let mut generation_two = pending_preview();
    generation_two.sessions[0].generation = 2;
    replace(&mut cx, &view, generation_two.clone());

    composer.update(&mut cx, |composer, cx| {
        composer.decide(call.clone(), ApprovalDecision::AllowOnce, 1, cx);
    });
    assert!(
        intents.borrow().is_empty(),
        "a gen1 closure must not authorize the same call in gen2"
    );

    composer.update(&mut cx, |composer, cx| {
        composer.decide(call.clone(), ApprovalDecision::AllowOnce, 2, cx);
    });
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::Approval {
            call: call.clone(),
            decision: ApprovalDecision::AllowOnce,
            generation: 2,
        }]
    );

    let mut submitting = generation_two.clone();
    let TimelineItem::Tool(tool) = &mut Rc::make_mut(&mut submitting.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    tool.approval = ApprovalState::Submitting;
    replace(&mut cx, &view, submitting);
    composer.update(&mut cx, |composer, cx| {
        composer.decide(call.clone(), ApprovalDecision::AllowOnce, 2, cx);
    });
    assert_eq!(
        intents.borrow().len(),
        1,
        "Submitting must not grow intents from a direct old decision"
    );

    let mut other_call = generation_two;
    let TimelineItem::Tool(tool) = &mut Rc::make_mut(&mut other_call.sessions[0].items)[2] else {
        panic!("tool fixture");
    };
    tool.key = ToolCallKey::new(session("one"), "call-2");
    replace(&mut cx, &view, other_call);
    composer.update(&mut cx, |composer, cx| {
        composer.decide(call.clone(), ApprovalDecision::AllowOnce, 2, cx);
    });
    assert_eq!(
        intents.borrow().len(),
        1,
        "an old key must not decide a different pending call"
    );
}

#[gpui_kit::test]
fn unchanged_markdown_is_not_set_again_when_projection_or_render_repeats(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview(cx, preview());
    let mut cx = visual(handle, cx);
    let timeline = view
        .read_with(&cx, |view, _| view.timeline.clone())
        .expect("Timeline");
    assert_eq!(
        timeline.read_with(&cx, |timeline, _| timeline.markdown_update_count()),
        0
    );

    replace(&mut cx, &view, preview());
    settle(&mut cx);
    assert_eq!(
        timeline.read_with(&cx, |timeline, _| timeline.markdown_update_count()),
        0,
        "identical content must not be parsed or updated again"
    );

    let mut changed = preview();
    let TimelineItem::Model { markdown, .. } = &mut Rc::make_mut(&mut changed.sessions[0].items)[1]
    else {
        panic!("Markdown fixture");
    };
    *markdown = format!("{markdown}\n\nOnly this message changed.").into();
    replace(&mut cx, &view, changed.clone());
    assert_eq!(
        timeline.read_with(&cx, |timeline, _| timeline.markdown_update_count()),
        1
    );
    replace(&mut cx, &view, changed);
    assert_eq!(
        timeline.read_with(&cx, |timeline, _| timeline.markdown_update_count()),
        1,
        "an unrelated replacement must not update either Markdown state"
    );
}

fn set_markdown(projection: &mut WorkbenchProjection, session_index: usize, text: &str) {
    let TimelineItem::Model { markdown, .. } =
        &mut Rc::make_mut(&mut projection.sessions[session_index].items)[1]
    else {
        panic!("Markdown fixture");
    };
    *markdown = text.into();
}

#[gpui_kit::test]
fn interleaved_sessions_compare_markdown_with_their_own_previous_snapshot(cx: &mut TestAppContext) {
    let mut initial = preview();
    set_markdown(&mut initial, 0, "shared");
    set_markdown(&mut initial, 1, "B old");
    let (handle, view, _) = open_preview(cx, initial.clone());
    let mut cx = visual(handle, cx);
    let timeline = view
        .read_with(&cx, |view, _| view.timeline.clone())
        .expect("Timeline");

    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
    });
    settle(&mut cx);
    assert_eq!(
        timeline.read_with(&cx, |timeline, cx| timeline.markdown_source("model-1", cx)),
        "B old"
    );
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("one"), window, cx));
    });
    settle(&mut cx);

    let mut b_updated = initial.clone();
    set_markdown(&mut b_updated, 1, "shared");
    replace(&mut cx, &view, b_updated.clone());
    assert_eq!(
        timeline.read_with(&cx, |timeline, _| timeline.markdown_update_count()),
        0
    );
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
    });
    settle(&mut cx);
    assert_eq!(
        timeline.read_with(&cx, |timeline, cx| timeline.markdown_source("model-1", cx)),
        "shared",
        "B must update even when A has the same text as B's new projection"
    );
    assert_eq!(
        timeline.read_with(&cx, |timeline, _| timeline.markdown_update_count()),
        1
    );

    let mut a_updated = b_updated.clone();
    set_markdown(&mut a_updated, 0, "A new");
    replace(&mut cx, &view, a_updated.clone());
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("one"), window, cx));
    });
    settle(&mut cx);
    assert_eq!(
        timeline.read_with(&cx, |timeline, cx| timeline.markdown_source("model-1", cx)),
        "A new"
    );
    assert_eq!(
        timeline.read_with(&cx, |timeline, _| timeline.markdown_update_count()),
        2,
        "each changed Session updates exactly once"
    );

    replace(&mut cx, &view, a_updated.clone());
    cx.update(|window, cx| {
        view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
        view.update(cx, |view, cx| view.open_session(session("one"), window, cx));
    });
    settle(&mut cx);
    assert_eq!(
        timeline.read_with(&cx, |timeline, _| timeline.markdown_update_count()),
        2,
        "unchanged content and Session switching must not set text again"
    );
}

#[gpui_kit::test]
fn unavailable_model_disables_send_instead_of_preserving_a_fake_capability(
    cx: &mut TestAppContext,
) {
    let mut projection = preview();
    projection.sessions[0].models = Rc::default();
    projection.sessions[0].initial_selection = None;
    let (handle, view, intents) = open_preview(cx, projection);
    let mut cx = visual(handle, cx);
    set_draft(&mut cx, &view, "cannot send", 0..3);
    cx.update(|window, cx| {
        assert_eq!(
            window.find("model-effort").label(),
            Some("Model unavailable")
        );
        window.click("composer-submit", cx);
    });
    settle(&mut cx);
    assert!(intents.borrow().is_empty());
}

#[gpui_kit::test]
fn stop_is_visible_while_running_and_clears_when_the_generation_or_execution_changes(
    cx: &mut TestAppContext,
) {
    let mut running = preview();
    running.sessions[0].execution = ExecutionState::Running;
    let (handle, view, intents) = open_preview(cx, running.clone());
    let mut cx = visual(handle, cx);

    cx.update(|window, _| {
        assert_eq!(window.find("session-stop").label(), Some("Stop"));
        assert_ne!(window.find("session-stop").disabled(), Some(true));
    });
    cx.update(|window, cx| window.click("session-stop", cx));
    settle(&mut cx);
    assert_eq!(
        intents.borrow().as_slice(),
        &[SessionIntent::Cancel {
            session: session("one"),
            generation: 1,
        }]
    );
    cx.update(|window, _| {
        assert_eq!(window.find("session-stop").label(), Some("Stopping…"));
        assert_eq!(window.find("session-stop").disabled(), Some(true));
    });

    let mut next_generation = running.clone();
    next_generation.sessions[0].generation = 2;
    replace(&mut cx, &view, next_generation);
    cx.update(|window, _| {
        assert_eq!(window.find("session-stop").label(), Some("Stop"));
        assert_ne!(window.find("session-stop").disabled(), Some(true));
    });

    let mut stopped = running.clone();
    stopped.sessions[0].generation = 3;
    stopped.sessions[0].execution = ExecutionState::Stopped;
    replace(&mut cx, &view, stopped);
    cx.update(|window, _| assert!(window.try_find("session-stop").is_none()));

    let mut offline = running;
    offline.sessions[0].connection = ConnectionState::Offline;
    replace(&mut cx, &view, offline);
    cx.update(|window, _| assert!(window.try_find("session-stop").is_none()));
}

#[gpui_kit::test]
fn stop_stays_inside_the_header_at_scaled_text(cx: &mut TestAppContext) {
    let mut running = preview();
    running.sessions[0].execution = ExecutionState::Running;
    running.sessions[0].title =
        "A very long session title that must not push the stop action out of view".into();
    let (handle, _, _) = open_preview_scaled(cx, running, 1.5);
    let mut cx = visual(handle, cx);
    cx.update(|window, _| {
        let stop = window.find("session-stop").bounds();
        let header = window.find("session-header").bounds();
        assert!(
            stop.right() <= header.right(),
            "stop overflows the header: {stop:?}"
        );
        assert!(
            stop.size.width >= px(24.) && stop.size.height >= px(24.),
            "stop hit target is too small: {stop:?}"
        );
    });
}

#[gpui_kit::test]
fn rejected_stop_keeps_the_action_available_and_explains_failure(cx: &mut TestAppContext) {
    let mut running = preview();
    running.sessions[0].execution = ExecutionState::Running;
    let (handle, view, intents) = open_preview_with(cx, running, EffectResult::Unavailable);
    let mut cx = visual(handle, cx);
    cx.update(|window, cx| window.click("session-stop", cx));
    settle(&mut cx);

    assert_eq!(intents.borrow().len(), 1);
    cx.update(|window, _| {
        assert_eq!(window.find("session-stop").label(), Some("Stop"));
        assert_ne!(window.find("session-stop").disabled(), Some(true));
    });
    let feedback = view.read_with(&cx, |view, cx| {
        view.composer
            .as_ref()
            .and_then(|composer| composer.read(cx).feedback())
    });
    assert!(
        feedback.is_some_and(|feedback| feedback.contains("Stop was not sent")),
        "a rejected stop must explain that nothing was sent"
    );
}

#[test]
fn action_availability_requires_a_valid_model() {
    assert_eq!(
        super::composer::primary_action(
            ConnectionState::Online,
            ExecutionState::NotExecuted,
            false,
            false,
            "draft",
        ),
        None
    );
}

fn narrow_selector_preview() -> WorkbenchProjection {
    let mut projection = preview();
    let alpha_route = ModelRoute {
        provider: "provider-alpha".to_owned(),
        model: "shared-id".to_owned(),
    };
    let beta_route = ModelRoute {
        provider: "provider-beta".to_owned(),
        model: "shared-id".to_owned(),
    };
    projection.sessions[0].models = Rc::new(vec![
        CatalogModel {
            route: alpha_route.clone(),
            name: "Shared Model".to_owned(),
            provider_name: "Provider Alpha".to_owned(),
            efforts: vec![ModelEffort {
                id: "high".to_owned(),
                name: "High".to_owned(),
            }],
            default_effort: Some("high".to_owned()),
        },
        CatalogModel {
            route: beta_route,
            name: "Shared Model".to_owned(),
            provider_name: "Provider Beta".to_owned(),
            efforts: Vec::new(),
            default_effort: None,
        },
    ]);
    projection.sessions[0].initial_selection = Some(ModelSelection {
        route: alpha_route,
        effort: Some("high".to_owned()),
    });
    projection
}

#[gpui_kit::test]
fn model_selector_with_failures_stays_within_narrow_scaled_window(cx: &mut TestAppContext) {
    let (handle, view, _) = open_preview_at_scaled(cx, narrow_selector_preview(), 860., 680., 1.25);
    let mut cx = visual(handle, cx);
    settle(&mut cx);
    let composer = view
        .read_with(&cx, |view, _| view.composer.clone())
        .unwrap();
    let focus = composer.read_with(&cx, super::composer::Composer::menu_focus);
    let failure = |provider: &str, name: &str, reason: &str| CatalogProviderFailure {
        provider: provider.to_owned(),
        provider_name: Some(name.to_owned()),
        reason: reason.to_owned(),
    };
    composer.update(&mut cx, |composer, cx| {
        composer.set_catalog_failures(
            vec![failure(
                "deepseek-official",
                "DeepSeek",
                "A very long provider failure explanation that must be truncated cleanly before it can overflow narrow windows",
            )],
            cx,
        );
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        let trigger = window.find("model-effort").bounds();
        let composer_bounds = window.find("session-composer-region").bounds();
        assert!(
            trigger.right() <= composer_bounds.right() + px(1.),
            "model selector overflows composer: {trigger:?} vs {composer_bounds:?}"
        );
        window.focus(&focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let menu = window.within("popup-menu");
        assert_eq!(menu.find(3usize).label(), Some("1 provider failed"));
        let failure_item = menu.find(4usize);
        let failure_label = failure_item.label().expect("bounded failure label");
        assert!(failure_label.starts_with("DeepSeek: "));
        assert!(failure_label.ends_with('…'));
        let menu_bounds = window.find("popup-menu").bounds();
        assert!(
            menu_bounds.right() <= px(860.),
            "popup menu overflows narrow window: {menu_bounds:?}"
        );
        window.press("escape", cx);
    });
    settle(&mut cx);

    // Collapsing embedded newlines, bounding long provider names, and capping
    // visible failure rows to four keeps the menu readable in narrow windows.
    composer.update(&mut cx, |composer, cx| {
        composer.set_catalog_failures(
            vec![
                failure(
                    "custom-overflow-provider",
                    "Very Long\nCustom\r\nGateway Provider Name Exceeding Limit",
                    "First line\r\n  second line with a long explanation that must be truncated cleanly",
                ),
                failure("provider-2", "Provider Two", "timeout"),
                failure("provider-3", "Provider Three", "HTTP 503"),
                failure("provider-4", "Provider Four", "invalid token"),
                failure("provider-5", "Provider Five", "rate limited"),
                failure("provider-6", "Provider Six", "DNS error"),
            ],
            cx,
        );
    });
    settle(&mut cx);

    cx.update(|window, cx| {
        window.focus(&focus, cx);
        window.render_frame(cx);
        window.press("enter", cx);
        let menu = window.within("popup-menu");
        assert_eq!(menu.find(3usize).label(), Some("6 providers failed"));
        let first_failure_item = menu.find(4usize);
        let first_failure = first_failure_item.label().expect("bounded first failure");
        assert!(!first_failure.contains('\n'));
        assert!(!first_failure.contains('\r'));
        let (provider, reason) = first_failure
            .split_once(": ")
            .expect("provider: reason failure format");
        assert!(provider.ends_with('…'));
        assert!(reason.starts_with("First line second line"));
        assert!(reason.ends_with('…'));
        assert_eq!(menu.find(8usize).label(), Some("+2 more failed"));
        assert_eq!(menu.find(10usize).label(), Some("Manage models…"));
        assert!(menu.try_find(11usize).is_none());
        let menu_bounds = window.find("popup-menu").bounds();
        assert!(
            menu_bounds.right() <= px(860.),
            "popup menu with capped failures overflows narrow window: {menu_bounds:?}"
        );
        window.press("escape", cx);
    });
}

#[gpui_kit::test]
fn models_settings_narrow_window_and_scaled_text_render_without_overflow(cx: &mut TestAppContext) {
    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let backend = super::models_settings_test_support::MockModelsBackend::new(
            super::models_settings_test_support::sample_models_snapshot_with_catalog(true),
        );
        let (handle, view, _) = open_preview_at_scaled(cx, preview(), 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        view.update(&mut cx, |view, _| {
            view.set_models_settings_backend_for_test(Some(Rc::new(backend)));
        });
        settle(&mut cx);

        cx.update(|window, cx| {
            window.click("models-settings-entry", cx);
        });
        super::models_settings_test_support::settle_sheet(&mut cx);

        for (nav_id, expects_footer) in [
            ("models-nav-default-model", true),
            ("models-nav-issues", false),
            ("models-nav-provider-alpha", true),
            ("models-nav-provider-deepseek-official", true),
            ("models-nav-add-provider", true),
        ] {
            cx.update(|window, cx| {
                window.click(nav_id, cx);
                window.render_frame(cx);
                let panel_bounds = window.find("models-settings-panel").bounds();
                let nav_bounds = window.find("models-settings-nav-rail").bounds();
                let detail_bounds = window.find("models-settings-detail-pane").bounds();
                assert!(
                    window.try_find("models-settings-close").is_none(),
                    "Sheet-hosted panel must not render a duplicate Close button"
                );
                assert!(
                    window.try_find("models-settings-header").is_some(),
                    "Sheet TitleBar must render the Models header"
                );
                assert!(
                    panel_bounds.right() <= px(1120.5) && panel_bounds.bottom() <= px(760.5),
                    "sheet overflows 1120x760 at scale {text_scale} on {nav_id}: {panel_bounds:?}"
                );
                assert!(
                    nav_bounds.right() <= detail_bounds.left() + px(1.),
                    "nav rail overlaps detail pane at scale {text_scale} on {nav_id}: {nav_bounds:?} vs {detail_bounds:?}"
                );
                assert!(
                    detail_bounds.size.width > px(300.),
                    "detail pane collapsed at scale {text_scale} on {nav_id}: {detail_bounds:?}"
                );
                if expects_footer {
                    let footer_bounds = window.find("models-settings-footer").bounds();
                    assert!(
                        footer_bounds.bottom() <= px(760.5),
                        "models-settings-footer overflows 1120x760 at scale {text_scale} on {nav_id}: {footer_bounds:?}"
                    );
                }
                if nav_id == "models-nav-provider-alpha" {
                    let save_key_bounds = window.find("models-credential-save").bounds();
                    assert!(
                        save_key_bounds.size.height >= px(24.0)
                            && save_key_bounds.size.width >= px(24.0),
                        "models-credential-save must meet >=24x24 hit target at scale {text_scale}: {save_key_bounds:?}"
                    );
                    assert!(
                        save_key_bounds.right() <= detail_bounds.right() + px(1.),
                        "models-credential-save overflows detail pane at scale {text_scale}: {save_key_bounds:?} vs {detail_bounds:?}"
                    );
                }
            });
            settle(&mut cx);
        }

        // Also verify Add Provider in both Built-in catalog (with selected preset) and Custom modes.
        for click_id in ["models-catalog-preset-bedrock", "models-add-mode-custom"] {
            cx.update(|window, cx| {
                if window.try_find(click_id).is_some() {
                    window.click(click_id, cx);
                    window.render_frame(cx);
                }
                let panel_bounds = window.find("models-settings-panel").bounds();
                let footer_bounds = window.find("models-settings-footer").bounds();
                assert!(
                    panel_bounds.right() <= px(1120.5) && panel_bounds.bottom() <= px(760.5),
                    "sheet overflows 1120x760 at scale {text_scale} on {click_id}: {panel_bounds:?}"
                );
                assert!(
                    footer_bounds.bottom() <= px(760.5),
                    "models-settings-footer overflows 1120x760 at scale {text_scale} on {click_id}: {footer_bounds:?}"
                );
            });
            settle(&mut cx);
        }

        cx.update(|window, cx| {
            view.update(cx, |view, cx| view.close_models_settings(window, cx));
        });
        settle(&mut cx);
    }
}

#[gpui_kit::test]
fn user_question_dock_narrow_window_and_scaled_text_preserve_timeline_and_footer(
    cx: &mut TestAppContext,
) {
    use metis::client::{UserQuestionIntent, UserQuestionItem, UserQuestionOption};

    let long_detail = (1..=14)
        .map(|step| format!("{step}. Verify rollout checkpoint {step} before continuing."))
        .collect::<Vec<_>>()
        .join("\n");

    let plan_question = super::sample_user_question_projection(
        "evt-scale-plan",
        vec![UserQuestionItem {
            id: "q-scale".to_owned(),
            question: "Approve this multi-step migration plan?".to_owned(),
            header: Some("Plan review".to_owned()),
            detail: Some(format!("## Migration Plan\n\n{long_detail}")),
            options: vec![
                UserQuestionOption {
                    label: "Approve plan".to_owned(),
                    description: Some("Execute all migration steps in order".to_owned()),
                },
                UserQuestionOption {
                    label: "Revise scope".to_owned(),
                    description: Some("Narrow the rollout to staging first".to_owned()),
                },
                UserQuestionOption {
                    label: "Hold rollout".to_owned(),
                    description: Some("Pause until next release window".to_owned()),
                },
            ],
            multi_select: false,
            intent: Some(UserQuestionIntent::PlanReview {
                approve: "Approve plan".to_owned(),
                call_id: Some("call-1".to_owned()),
            }),
        }],
        None,
        super::super::host_projection::UserQuestionLifecycle::Pending,
    );

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let (handle, view, _) = open_preview_at_scaled(cx, preview(), 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        settle(&mut cx);

        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.set_user_question_for_test(
                    &session("one"),
                    Some(plan_question.clone()),
                    window,
                    cx,
                );
            });
        });
        settle(&mut cx);

        let body_scroll = view
            .read_with(&cx, |view, cx| {
                view.composer
                    .as_ref()
                    .expect("Composer")
                    .read(cx)
                    .question_body_scroll()
                    .cloned()
            })
            .expect("question body scroll handle");

        cx.update(|window, _| {
            let timeline = window.find("session-timeline-content").bounds();
            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: timeline collapsed below MIN_TIMELINE_HEIGHT: {timeline:?}"
            );

            let dock = window.find("question-dock").bounds();
            assert!(
                dock.right() <= px(1120.5) && dock.bottom() <= px(760.5),
                "scale {text_scale}: question-dock overflows 1120x760: {dock:?}"
            );

            let stats = window.find("composer-stats").bounds();
            assert!(
                stats.right() <= px(1120.5) && stats.bottom() <= px(760.5),
                "scale {text_scale}: composer-stats footer clipped at 1120x760: {stats:?}"
            );

            assert!(
                body_scroll.max_offset().y > px(0.),
                "scale {text_scale}: long plan-review detail must scroll inside question-dock-body"
            );

            let buttons: Vec<_> = window
                .within("question-dock")
                .elements()
                .into_iter()
                .filter(|element| element.role() == Some(Role::Button))
                .collect();
            assert!(
                buttons.len() >= 4,
                "scale {text_scale}: expected interactive option/action buttons: {buttons:?}"
            );
            for button in buttons {
                let size = button.bounds().size;
                assert!(
                    size.width >= px(24.) && size.height >= px(24.),
                    "scale {text_scale}: hit target below 24x24: {button:?}"
                );
            }
        });
    }
}

#[gpui_kit::test]
fn user_question_dock_coexistence_with_approval_and_queue_preserves_timeline_and_stats(
    cx: &mut TestAppContext,
) {
    use metis::client::{UserQuestionIntent, UserQuestionItem, UserQuestionOption};

    let long_detail = (1..=14)
        .map(|step| format!("{step}. Verify rollout checkpoint {step} before continuing."))
        .collect::<Vec<_>>()
        .join("\n");

    let plan_question = super::sample_user_question_projection(
        "evt-coexist-plan",
        vec![UserQuestionItem {
            id: "q-coexist".to_owned(),
            question: "Approve plan while approval dock and queue are active?".to_owned(),
            header: Some("Plan review".to_owned()),
            detail: Some(format!("## Migration Plan\n\n{long_detail}")),
            options: vec![
                UserQuestionOption {
                    label: "Approve plan".to_owned(),
                    description: Some("Proceed with migration".to_owned()),
                },
                UserQuestionOption {
                    label: "Revise scope".to_owned(),
                    description: Some("Narrow scope first".to_owned()),
                },
            ],
            multi_select: false,
            intent: Some(UserQuestionIntent::PlanReview {
                approve: "Approve plan".to_owned(),
                call_id: Some("call-1".to_owned()),
            }),
        }],
        None,
        super::super::host_projection::UserQuestionLifecycle::Pending,
    );

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let (handle, view, _) =
            open_preview_at_scaled(cx, queued_preview(), 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        settle(&mut cx);

        cx.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.set_user_question_for_test(
                    &session("one"),
                    Some(plan_question.clone()),
                    window,
                    cx,
                );
            });
        });
        settle(&mut cx);

        let body_scroll = view
            .read_with(&cx, |view, cx| {
                view.composer
                    .as_ref()
                    .expect("Composer")
                    .read(cx)
                    .question_body_scroll()
                    .cloned()
            })
            .expect("question body scroll handle");

        cx.update(|window, _| {
            let timeline = window.find("session-timeline-content").bounds();
            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: coexistence collapsed timeline below MIN_TIMELINE_HEIGHT: {timeline:?}"
            );

            let approval = window.find("approval-dock-call-1").bounds();
            let dock = window.find("question-dock").bounds();
            assert!(
                approval.bottom() <= dock.top() + px(1.),
                "scale {text_scale}: ApprovalDock must stack above QuestionDock: {approval:?} vs {dock:?}"
            );
            assert!(
                dock.right() <= px(1120.5) && dock.bottom() <= px(760.5),
                "scale {text_scale}: question-dock overflows 1120x760: {dock:?}"
            );

            let stats = window.find("composer-stats").bounds();
            assert!(
                stats.right() <= px(1120.5) && stats.bottom() <= px(760.5),
                "scale {text_scale}: composer-stats footer clipped at 1120x760: {stats:?}"
            );

            assert!(
                body_scroll.max_offset().y > px(0.),
                "scale {text_scale}: long plan-review detail must scroll inside question-dock-body"
            );
        });
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn jobs_rail_layout_narrow_window_and_scaled_text_preserve_chat_and_scroll_hygiene(
    cx: &mut TestAppContext,
) {
    use super::super::host_projection::{JobOutputProjection, JobProjectionStatus};
    use metis::client::{JobChunk, JobChunkChannel};

    let linked_key = ToolCallKey {
        session: session("one"),
        call_id: "call-1".to_owned(),
    };
    let jobs = super::sample_jobs_projection(
        vec![
            super::sample_job_record(
                "j-long",
                "Long running verification pipeline with streaming logs",
                JobProjectionStatus::Running,
                Some("phase 3/4"),
                None,
                Some(linked_key),
                true,
            ),
            super::sample_job_record(
                "j-done",
                "Completed build script",
                JobProjectionStatus::Completed,
                None,
                Some("exit code: 0"),
                None,
                false,
            ),
            super::sample_job_record(
                "j-unknown",
                "Previous session daemon",
                JobProjectionStatus::Unknown,
                None,
                None,
                None,
                false,
            ),
        ],
        false,
        None,
    );
    let long_chunks: Vec<JobChunk> = (1..=40)
        .map(|i| JobChunk {
            at: i,
            text: format!(
                "line {i:02}: verifying background job streaming output inside single rail body\n"
            ),
            channel: Some(if i % 5 == 0 {
                JobChunkChannel::Stderr
            } else {
                JobChunkChannel::Stdout
            }),
            gap_before: false,
        })
        .collect();
    let long_output = JobOutputProjection {
        job_id: "j-long".to_owned(),
        chunks: long_chunks,
        buffered_bytes: 2800,
        truncated_bytes: 0,
        next_offset: 2800,
        earliest_offset: 0,
        total_bytes: 2800,
        lossy: false,
        gap_detected: false,
        spill_paths: Vec::new(),
        following: true,
        error: None,
    };

    // 1. Wide desktop 1440×900: 268px sidebar, 380px rail, 16px gutter, >= 480px chat floor.
    {
        let (handle, view, _) = open_preview_at_scaled(cx, preview(), 1440., 900., 1.0);
        let mut cx = visual(handle, cx);
        settle(&mut cx);
        cx.update(|_, cx| {
            view.update(cx, |view, cx| {
                view.set_jobs_for_test(&session("one"), jobs.clone(), cx);
                view.set_job_output_for_test(
                    &session("one"),
                    "j-long",
                    Some(long_output.clone()),
                    cx,
                );
            });
        });
        settle(&mut cx);
        cx.update(|window, cx| window.click("jobs-rail-entry", cx));
        settle(&mut cx);
        cx.update(|window, cx| window.click("job-inspect-j-long", cx));
        settle(&mut cx);

        let body_scroll = view
            .read_with(&cx, |view, _| view.jobs_body_scroll())
            .expect("jobs body scroll handle");
        cx.update(|window, _| {
            let navigation = window.find("session-navigation").bounds();
            let chat = window.find("session-chat-region").bounds();
            let rail = window.find("session-jobs-rail").bounds();
            assert_eq!(navigation.size.width, px(268.));
            assert!(chat.size.width >= px(480.));
            assert_eq!(rail.size.width, px(380.));
            assert_eq!(rail.origin.x, chat.right() + px(16.));
            assert!(rail.right() <= px(1440.5));
            assert!(
                body_scroll.max_offset().y > px(0.),
                "1440x900: expanded long output must scroll in the single jobs-rail-body owner"
            );
        });
    }

    // 2. Minimum compact window 1120×760 across 1.0×, 1.25×, 1.5× text scales.
    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let (handle, view, _) = open_preview_at_scaled(cx, preview(), 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        settle(&mut cx);
        cx.update(|_, cx| {
            view.update(cx, |view, cx| {
                view.set_jobs_for_test(&session("one"), jobs.clone(), cx);
                view.set_job_output_for_test(
                    &session("one"),
                    "j-long",
                    Some(long_output.clone()),
                    cx,
                );
            });
        });
        settle(&mut cx);
        cx.update(|window, cx| window.click("jobs-rail-entry", cx));
        settle(&mut cx);
        cx.update(|window, cx| window.click("job-inspect-j-long", cx));
        settle(&mut cx);

        let body_scroll = view
            .read_with(&cx, |view, _| view.jobs_body_scroll())
            .expect("jobs body scroll handle");
        cx.update(|window, _| {
            let navigation = window.find("session-navigation").bounds();
            let chat = window.find("session-chat-region").bounds();
            let rail = window.find("session-jobs-rail").bounds();
            let header = window.find("session-header").bounds();
            let entry = window.find("jobs-rail-entry").bounds();
            assert_eq!(navigation.size.width, px(240.));
            assert!(
                chat.size.width >= px(480.),
                "scale {text_scale}: chat width dropped below 480px floor: {chat:?}"
            );
            assert_eq!(rail.size.width, px(360.));
            assert_eq!(rail.origin.x, chat.right() + px(16.));
            assert!(rail.right() <= px(1120.5) && rail.bottom() <= px(760.5));
            assert!(
                entry.right() <= header.right() + px(0.5),
                "scale {text_scale}: jobs-rail-entry overflows header: {entry:?} vs {header:?}"
            );
            assert!(
                body_scroll.max_offset().y > px(0.),
                "scale {text_scale}: expanded long output must scroll in jobs-rail-body"
            );

            // Verify all buttons inside Jobs Rail meet A11Y-03 >= 24×24 minimum hit target.
            let buttons: Vec<_> = window
                .within("session-jobs-rail")
                .elements()
                .into_iter()
                .filter(|el| el.role() == Some(Role::Button))
                .collect();
            assert!(
                buttons.len() >= 5,
                "scale {text_scale}: expected close + row + action buttons in Jobs Rail: {buttons:?}"
            );
            for button in buttons {
                let size = button.bounds().size;
                assert!(
                    size.width >= px(24.) && size.height >= px(24.),
                    "scale {text_scale}: Jobs Rail button below 24×24 hit target: {button:?}"
                );
            }
        });
    }

    // 3. Narrow overlay threshold 1080×760: drops to 380px right overlay preserving >= 480px chat.
    {
        let (handle, view, _) = open_preview_at_scaled(cx, preview(), 1080., 760., 1.0);
        let mut cx = visual(handle, cx);
        settle(&mut cx);
        cx.update(|_, cx| {
            view.update(cx, |view, cx| {
                view.set_jobs_for_test(&session("one"), jobs.clone(), cx);
            });
        });
        settle(&mut cx);
        cx.update(|window, cx| window.click("jobs-rail-entry", cx));
        settle(&mut cx);
        cx.update(|window, _| {
            let navigation = window.find("session-navigation").bounds();
            let chat = window.find("session-chat-region").bounds();
            let rail = window.find("session-jobs-rail").bounds();
            assert_eq!(navigation.size.width, px(268.));
            assert!(chat.size.width >= px(480.));
            assert_eq!(rail.size.width, px(380.));
            assert!(
                rail.origin.x < chat.right(),
                "1080x760: rail should overlay chat below side-by-side floor"
            );
            assert!(rail.right() <= px(1080.5));
        });
    }
}

fn stats_summary_ids(
    session_key: &SessionKey,
) -> (
    gpui_kit::SharedString,
    gpui_kit::SharedString,
    gpui_kit::SharedString,
) {
    use gpui_kit::SharedString;

    let suffix = super::super::session_id(session_key);
    (
        SharedString::from(super::super::logical_id("activity", &[&suffix]) + "-summary"),
        SharedString::from(super::super::logical_id("usage", &[&suffix]) + "-summary"),
        SharedString::from(super::super::logical_id("context", &[&suffix]) + "-summary"),
    )
}

#[gpui_kit::test]
fn composer_stats_hides_blank_all_zero_and_missing_domains(cx: &mut TestAppContext) {
    use crate::workbench::stats::{ActivityInput, StatsInput, UsageInput};

    let (activity_summary_id, usage_summary_id, context_summary_id) =
        stats_summary_ids(&session("one"));

    // 1. Blank all-zero session stats (matching fresh Host payload) must hide the entire
    // `composer-stats` dock instead of rendering `Activity · 0 turns · 0 steps`.
    {
        let mut blank = preview();
        blank.sessions[0].stats = StatsInput {
            activity: Some(ActivityInput::default()),
            usage: Some(UsageInput::default()),
            context: None,
        };
        let (handle, _, _) = open_preview_at_scaled(cx, blank, 1120., 760., 1.0);
        let mut cx = visual(handle, cx);
        settle(&mut cx);
        cx.update(|window, _| {
            assert!(
                window.try_find("composer-stats").is_none(),
                "blank all-zero stats must not render an empty or zero-padded composer-stats dock"
            );
        });
    }

    // 2. Partial domain (Usage only): renders only Usage and hides Activity + Context.
    {
        let mut partial = preview();
        partial.sessions[0].stats = StatsInput {
            activity: Some(ActivityInput::default()),
            usage: Some(UsageInput {
                uncached_input: 12_000,
                cache_read: 8_000,
                cache_write: 0,
                output: 4_000,
            }),
            context: None,
        };
        let (handle, _, _) = open_preview_at_scaled(cx, partial, 1120., 760., 1.0);
        let mut cx = visual(handle, cx);
        settle(&mut cx);
        cx.update(|window, _| {
            assert!(window.try_find("composer-stats").is_some());
            assert!(window.try_find(activity_summary_id.clone()).is_none());
            assert!(window.try_find(usage_summary_id.clone()).is_some());
            assert!(window.try_find(context_summary_id.clone()).is_none());
        });
    }
}

#[gpui_kit::test]
fn composer_stats_renders_large_values_without_clipping_at_narrow_window_and_150_zoom(
    cx: &mut TestAppContext,
) {
    use crate::workbench::stats::{
        ActivityInput, ContextBreakdown, ContextInput, StatsInput, UsageInput,
    };

    let (activity_summary_id, usage_summary_id, context_summary_id) =
        stats_summary_ids(&session("one"));

    let mut large = preview();
    large.sessions[0].stats = StatsInput {
        activity: Some(ActivityInput {
            turns: 128,
            steps: 412,
            llm_ms: 872_000,
            tool_ms: 225_000,
            ttft_ms: 741_600,
            ttft_steps: 412,
            decode_ms: 600_000,
            decode_tokens: 85_200,
        }),
        usage: Some(UsageInput {
            uncached_input: 250_000,
            cache_read: 730_000,
            cache_write: 20_000,
            output: 245_678,
        }),
        context: Some(ContextInput {
            context_window: Some(200_000),
            projected_tokens: 174_000,
            breakdown: Some(ContextBreakdown {
                system: 16_800,
                tools: 24_200,
                messages: 133_000,
            }),
        }),
    };
    large.sessions[1].stats = StatsInput {
        activity: Some(ActivityInput::default()),
        usage: Some(UsageInput::default()),
        context: None,
    };

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let (handle, view, _) = open_preview_at_scaled(cx, large.clone(), 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        settle(&mut cx);

        cx.update(|window, cx| {
            let composer = window.find("session-composer-content").bounds();
            let stats = window.find("composer-stats").bounds();
            let timeline = window.find("session-timeline-content").bounds();
            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: timeline collapsed below floor: {timeline:?}"
            );
            assert!(
                stats.left() >= composer.left() - px(1.)
                    && stats.right() <= composer.right() + px(1.)
                    && stats.right() <= px(1120.5)
                    && stats.bottom() <= px(760.5),
                "scale {text_scale}: collapsed large composer-stats clipped at 1120x760: {stats:?} vs {composer:?}"
            );

            for summary_id in [
                activity_summary_id.clone(),
                usage_summary_id.clone(),
                context_summary_id.clone(),
            ] {
                let chip = window.find(summary_id.clone()).bounds();
                assert!(
                    chip.right() <= composer.right() + px(1.)
                        && chip.bottom() <= px(760.5)
                        && chip.size.width >= px(24.)
                        && chip.size.height >= px(24.),
                    "scale {text_scale}: stats chip {summary_id} clipped or below 24x24: {chip:?}"
                );
            }

            window.click(activity_summary_id.clone(), cx);
            window.click(usage_summary_id.clone(), cx);
            window.click(context_summary_id.clone(), cx);
            window.render_frame(cx);

            let expanded_stats = window.find("composer-stats").bounds();
            let expanded_timeline = window.find("session-timeline-content").bounds();
            assert!(
                expanded_timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: expanded stats collapsed timeline below floor: {expanded_timeline:?}"
            );
            assert!(
                expanded_stats.left() >= composer.left() - px(1.)
                    && expanded_stats.right() <= composer.right() + px(1.)
                    && expanded_stats.right() <= px(1120.5)
                    && expanded_stats.bottom() <= px(760.5),
                "scale {text_scale}: expanded large composer-stats clipped at 1120x760: {expanded_stats:?} vs {composer:?}"
            );
        });

        cx.update(|window, cx| {
            view.update(cx, |view, cx| view.open_session(session("two"), window, cx));
        });
        settle(&mut cx);
        cx.update(|window, _| {
            assert!(
                window.try_find("composer-stats").is_none(),
                "scale {text_scale}: switching to blank session must not leak prior session stats"
            );
        });
    }
}

fn assert_permission_dialog_bounds(
    cx: &mut VisualTestContext,
    view: &Entity<Workbench>,
    text_scale: f32,
) {
    use metis::client::PERMISSION_PRESET_DANGER_FULL_ACCESS;

    let key = session("one");
    let composer = view
        .read_with(cx, |view, _| view.composer.clone())
        .expect("Composer");
    let permission_focus =
        composer.read_with(cx, super::super::composer::Composer::permission_focus);
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            let _ = view.request_session_permission_preset(
                &key,
                PERMISSION_PRESET_DANGER_FULL_ACCESS.to_owned(),
                Some(permission_focus.clone()),
                window,
                cx,
            );
        });
    });
    settle(cx);
    cx.update(|window, cx| {
        let surface = window.find("surface").bounds();
        let ack = window.find("permission-confirm-ack").bounds();
        let cancel = window.find("permission-confirm-cancel").bounds();
        let submit = window.find("permission-confirm-submit").bounds();
        assert!(
            surface.left() >= px(0.)
                && surface.top() >= px(0.)
                && surface.right() <= px(1120.5)
                && surface.bottom() <= px(760.5),
            "scale {text_scale}: confirmation Dialog overflows 1120x760 viewport: {surface:?}"
        );
        assert!(
            ack.right() <= surface.right() + px(1.)
                && cancel.right() <= submit.left() + px(1.)
                && submit.right() <= surface.right() + px(1.)
                && submit.bottom() <= surface.bottom() + px(1.),
            "scale {text_scale}: confirmation Dialog controls clipped: ack={ack:?}, cancel={cancel:?}, submit={submit:?}, surface={surface:?}"
        );
        assert!(
            cancel.size.width >= px(24.)
                && cancel.size.height >= px(24.)
                && submit.size.width >= px(24.)
                && submit.size.height >= px(24.),
            "scale {text_scale}: confirmation Dialog buttons below 24x24 hit target"
        );
        window.click("permission-confirm-cancel", cx);
    });
    settle(cx);
}

#[gpui_kit::test]
fn permission_selector_and_confirmation_dialog_stay_within_narrow_window_and_150_zoom(
    cx: &mut TestAppContext,
) {
    use metis::client::{
        PERMISSION_PRESET_DANGER_FULL_ACCESS, PermissionCatalog, PermissionPresetOption,
        PermissionSelection,
    };

    let long_catalog = Rc::new(PermissionCatalog {
        default_options: vec![],
        options: vec![
            PermissionPresetOption {
                value: "read-only".to_owned(),
                name: "Read Only".to_owned(),
                description: Some("Inspect files without editing the workspace.".to_owned()),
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
                value: PERMISSION_PRESET_DANGER_FULL_ACCESS.to_owned(),
                name: "Danger: Full Access".to_owned(),
                description: Some(
                    "Run commands and edit files without sandbox isolation or approval prompts."
                        .to_owned(),
                ),
            },
        ],
        default_preset: "workspace-write".to_owned(),
    });

    for (preset_value, text_scale) in [
        ("workspace-write", 1.25_f32),
        ("workspace-write", 1.5_f32),
        (PERMISSION_PRESET_DANGER_FULL_ACCESS, 1.25_f32),
        (PERMISSION_PRESET_DANGER_FULL_ACCESS, 1.5_f32),
    ] {
        let mut projection = preview();
        projection.sessions[0].permission = SessionPermissionState {
            selection: Some(PermissionSelection {
                current_value: preset_value.to_owned(),
            }),
            catalog: PermissionCatalogState::Ready(Rc::clone(&long_catalog)),
            pending_preset: None,
            last_error: None,
        };
        let (handle, view, _) = open_preview_at_scaled(cx, projection, 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        settle(&mut cx);

        cx.update(|window, _| {
            let composer = window.find("session-composer-content").bounds();
            let toolbar = window.find("composer-toolbar").bounds();
            let trigger = window.find("permission-preset").bounds();
            let model = window.find("model-effort").bounds();
            let submit = window.find("composer-submit").bounds();
            let stats = window.find("composer-stats").bounds();

            assert!(
                trigger.left() >= toolbar.left() - px(1.)
                    && trigger.right() <= model.left() + px(1.),
                "preset {preset_value} @ {text_scale}: permission trigger overlaps model selector: {trigger:?} vs {model:?}"
            );
            assert!(
                submit.right() <= toolbar.right() + px(1.)
                    && submit.right() <= composer.right() + px(1.)
                    && toolbar.right() <= px(1120.5),
                "preset {preset_value} @ {text_scale}: composer toolbar overflows narrow window: {submit:?} vs {toolbar:?}"
            );
            assert!(
                trigger.size.width >= px(24.) && trigger.size.height >= px(24.),
                "preset {preset_value} @ {text_scale}: permission trigger below 24x24 hit target: {trigger:?}"
            );
            assert!(
                stats.right() <= composer.right() + px(1.) && stats.bottom() <= px(760.5),
                "preset {preset_value} @ {text_scale}: composer stats clipped alongside permission trigger: {stats:?}"
            );
        });

        if preset_value == "workspace-write" {
            assert_permission_dialog_bounds(&mut cx, &view, text_scale);
        }
    }
}

fn assert_hostile_permission_dialog_bounds(cx: &mut VisualTestContext, view: &Entity<Workbench>) {
    use metis::client::PERMISSION_PRESET_DANGER_FULL_ACCESS;

    let key = session("one");
    cx.update(|window, cx| {
        view.update(cx, |view, cx| {
            let _ = view.request_session_permission_preset(
                &key,
                PERMISSION_PRESET_DANGER_FULL_ACCESS.to_owned(),
                None,
                window,
                cx,
            );
        });
    });
    settle(cx);
    cx.update(|window, cx| {
        let surface = window.find("surface").bounds();
        let preset_box = window.find("permission-confirm-preset").bounds();
        let desc = window.find("permission-confirm-description").bounds();
        let ack = window.find("permission-confirm-ack").bounds();
        let cancel = window.find("permission-confirm-cancel").bounds();
        let submit = window.find("permission-confirm-submit").bounds();
        assert!(
            surface.left() >= px(0.)
                && surface.top() >= px(0.)
                && surface.right() <= px(1120.5)
                && surface.bottom() <= px(760.5)
                && surface.size.width <= px(465.),
            "confirmation Dialog overflowed 460px / 1120x760 @ 150%: {surface:?}"
        );
        assert!(
            preset_box.right() <= surface.right() + px(1.)
                && desc.right() <= surface.right() + px(1.)
                && ack.right() <= surface.right() + px(1.)
                && cancel.right() <= submit.left() + px(1.)
                && submit.right() <= surface.right() + px(1.)
                && submit.bottom() <= surface.bottom() + px(1.),
            "confirmation Dialog children overflowed surface: preset={preset_box:?}, desc={desc:?}, ack={ack:?}, cancel={cancel:?}, submit={submit:?}, surface={surface:?}"
        );
        assert!(
            cancel.size.width >= px(24.)
                && cancel.size.height >= px(24.)
                && submit.size.width >= px(24.)
                && submit.size.height >= px(24.),
            "confirmation Dialog buttons fell below 24x24 hit target"
        );
        window.click("permission-confirm-cancel", cx);
    });
    settle(cx);
}

#[gpui_kit::test]
fn permission_long_and_multiline_host_strings_stay_bounded_at_narrow_150_zoom(
    cx: &mut TestAppContext,
) {
    use metis::client::{
        PERMISSION_PRESET_DANGER_FULL_ACCESS, PermissionCatalog, PermissionPresetOption,
        PermissionSelection,
    };

    let long_name = "Enterprise\n\tSuperLongUnbrokenPermissionPresetNameWithoutSpaces_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    let long_desc = format!(
        "Line one with\n\nmultiple\tlines and {}",
        "unbroken_host_description_token_".repeat(12)
    );
    let hostile_catalog = Rc::new(PermissionCatalog {
        default_options: vec![],
        options: vec![
            PermissionPresetOption {
                value: "workspace-write".to_owned(),
                name: long_name.to_owned(),
                description: Some(long_desc.clone()),
            },
            PermissionPresetOption {
                value: PERMISSION_PRESET_DANGER_FULL_ACCESS.to_owned(),
                name: long_name.to_owned(),
                description: Some(long_desc),
            },
        ],
        default_preset: "workspace-write".to_owned(),
    });

    // 1. Offline trigger label collapses/truncates long multi-line Host name before appending status suffix.
    let mut offline_proj = preview();
    offline_proj.sessions[0].connection = ConnectionState::Offline;
    offline_proj.sessions[0].permission = SessionPermissionState {
        selection: Some(PermissionSelection {
            current_value: "workspace-write".to_owned(),
        }),
        catalog: PermissionCatalogState::Ready(Rc::clone(&hostile_catalog)),
        pending_preset: None,
        last_error: None,
    };
    let (handle, _view, _) = open_preview_at_scaled(cx, offline_proj, 1120., 760., 1.5);
    let mut cx_offline = visual(handle, cx);
    settle(&mut cx_offline);
    cx_offline.update(|window, _| {
        let trigger_node = window.find("permission-preset");
        let a11y = trigger_node
            .label()
            .expect("permission trigger accessible label");
        assert!(
            !a11y.contains('\n') && !a11y.contains('\t'),
            "trigger label must collapse Host control whitespace: {a11y:?}"
        );
        assert!(
            a11y.contains("offline"),
            "trigger label must preserve offline status suffix: {a11y:?}"
        );
        let toolbar = window.find("composer-toolbar").bounds();
        let trigger = trigger_node.bounds();
        let model = window.find("model-effort").bounds();
        let submit = window.find("composer-submit").bounds();
        assert!(
            trigger.right() <= model.left() + px(1.) && submit.right() <= toolbar.right() + px(1.),
            "hostile preset name overflowed narrow 150% toolbar: trigger={trigger:?}, model={model:?}, submit={submit:?}"
        );
    });

    // 2. Online Dialog with long unbroken + multi-line Host name & description stays within 460px at 1120x760 @ 150%.
    let mut online_proj = preview();
    online_proj.sessions[0].permission = SessionPermissionState {
        selection: Some(PermissionSelection {
            current_value: "workspace-write".to_owned(),
        }),
        catalog: PermissionCatalogState::Ready(hostile_catalog),
        pending_preset: None,
        last_error: None,
    };
    let (handle, view, _) = open_preview_at_scaled(cx, online_proj, 1120., 760., 1.5);
    let mut cx_online = visual(handle, cx);
    settle(&mut cx_online);
    assert_hostile_permission_dialog_bounds(&mut cx_online, &view);
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn standalone_approval_narrow_window_zoom_and_question_coexistence_preserve_bounds(
    cx: &mut TestAppContext,
) {
    use metis::client::{UserQuestionIntent, UserQuestionItem, UserQuestionOption};

    let long_detail = (1..=14)
        .map(|step| format!("{step}. Verify rollout checkpoint {step} before continuing."))
        .collect::<Vec<_>>()
        .join("\n");

    let plan_question = super::sample_user_question_projection(
        "evt-standalone-coexist",
        vec![UserQuestionItem {
            id: "q-coexist".to_owned(),
            question: "Approve plan while standalone approval dock is active?".to_owned(),
            header: Some("Plan review".to_owned()),
            detail: Some(format!("## Migration Plan\n\n{long_detail}")),
            options: vec![
                UserQuestionOption {
                    label: "Approve plan".to_owned(),
                    description: Some("Proceed with migration".to_owned()),
                },
                UserQuestionOption {
                    label: "Revise".to_owned(),
                    description: Some("Adjust rollout steps".to_owned()),
                },
            ],
            multi_select: false,
            intent: Some(UserQuestionIntent::PlanReview {
                approve: "Approve plan".to_owned(),
                call_id: None,
            }),
        }],
        None,
        super::super::host_projection::UserQuestionLifecycle::Pending,
    );

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        // 1. Live Pending standalone approval coexisting with QuestionDock and queued prompts.
        let mut coexist = queued_preview();
        Rc::make_mut(&mut coexist.sessions[0].items)
            .retain(|item| !matches!(item, TimelineItem::Tool(_)));
        coexist.sessions[0].standalone_approvals = vec![super::standalone_approval_projection(
            "ev-coexist",
            1,
            "mcp_production_deploy",
            Some("Publish staged build artifacts to the staging cluster after checks pass."),
            StandaloneApprovalState::Pending,
            None,
        )];

        let (handle, view, _) = open_preview_at_scaled(cx, coexist, 1120., 760., text_scale);
        let mut cx_coexist = visual(handle, cx);
        settle(&mut cx_coexist);

        cx_coexist.update(|window, cx| {
            view.update(cx, |view, cx| {
                view.set_user_question_for_test(
                    &session("one"),
                    Some(plan_question.clone()),
                    window,
                    cx,
                );
            });
        });
        settle(&mut cx_coexist);

        cx_coexist.update(|window, _| {
            let timeline = window.find("session-timeline-content").bounds();
            let approval = window.find("approval-dock-standalone-ev-coexist").bounds();
            let question = window.find("question-dock").bounds();
            let stats = window.find("composer-stats").bounds();
            let reject = window.find("approval-reject-standalone-ev-coexist").bounds();
            let allow = window.find("approval-allow-standalone-ev-coexist").bounds();

            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: standalone coexistence collapsed timeline below MIN_TIMELINE_HEIGHT: {timeline:?}"
            );
            assert!(
                approval.bottom() <= question.top() + px(1.),
                "scale {text_scale}: standalone ApprovalDock must stack strictly above QuestionDock: {approval:?} vs {question:?}"
            );
            assert!(
                approval.right() <= px(1120.5) && approval.bottom() <= px(760.5),
                "scale {text_scale}: standalone ApprovalDock overflows 1120x760: {approval:?}"
            );
            assert!(
                question.right() <= px(1120.5) && question.bottom() <= px(760.5),
                "scale {text_scale}: QuestionDock overflows 1120x760: {question:?}"
            );
            assert!(
                stats.right() <= px(1120.5) && stats.bottom() <= px(760.5),
                "scale {text_scale}: composer-stats clipped at 1120x760: {stats:?}"
            );
            assert!(
                reject.right() <= allow.left() + px(1.)
                    && allow.right() <= approval.right() + px(1.)
                    && reject.size.width >= px(24.)
                    && reject.size.height >= px(24.)
                    && allow.size.width >= px(24.)
                    && allow.size.height >= px(24.),
                "scale {text_scale}: standalone approval buttons overlap or fall below 24x24: reject={reject:?}, allow={allow:?}"
            );
        });

        // 2. Unanswerable Stale standalone approval (with badge, reason, notice, and Dismiss) at 1120x760.
        let stale = super::standalone_approval_projection(
            "audit:ev-stale-zoom",
            0,
            "mcp_production_deploy_with_long_name",
            Some("Historical approval request from before reconnect without a live handle."),
            StandaloneApprovalState::Unanswerable {
                reason: UnanswerableApprovalReason::Stale,
            },
            Some("Previous request could not be matched after reconnect."),
        );
        let (handle, _view, _) = open_preview_at_scaled(
            cx,
            super::standalone_preview(stale),
            1120.,
            760.,
            text_scale,
        );
        let mut cx_stale = visual(handle, cx);
        settle(&mut cx_stale);

        cx_stale.update(|window, _| {
            let timeline = window.find("session-timeline-content").bounds();
            let approval = window
                .find("approval-dock-standalone-audit:ev-stale-zoom")
                .bounds();
            let dismiss = window
                .find("approval-dismiss-standalone-audit:ev-stale-zoom")
                .bounds();
            let stats = window.find("composer-stats").bounds();

            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: stale standalone dock collapsed timeline: {timeline:?}"
            );
            assert!(
                approval.right() <= px(1120.5) && approval.bottom() <= px(760.5),
                "scale {text_scale}: stale standalone dock overflows 1120x760: {approval:?}"
            );
            assert!(
                dismiss.left() >= approval.left() - px(1.)
                    && dismiss.top() >= approval.top() - px(1.)
                    && dismiss.right() <= approval.right() + px(1.)
                    && dismiss.bottom() <= approval.bottom() + px(1.)
                    && dismiss.size.width >= px(24.)
                    && dismiss.size.height >= px(24.),
                "scale {text_scale}: Dismiss button clipped or below 24x24: dismiss={dismiss:?}, approval={approval:?}"
            );
            assert!(
                stats.right() <= px(1120.5) && stats.bottom() <= px(760.5),
                "scale {text_scale}: stats footer clipped under stale standalone dock: {stats:?}"
            );
        });
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn slash_command_popover_narrow_window_and_scaled_text_stay_within_bounds(cx: &mut TestAppContext) {
    use metis::client::{CommandDescriptor, CommandInputDescriptor};

    let descriptors: Rc<Vec<CommandDescriptor>> = Rc::new(
        (1..=10)
            .map(|idx| CommandDescriptor {
                definition_id: Some(format!("plugin:cmd-{idx}")),
                name: if idx == 1 {
                    "permission".to_owned()
                } else {
                    format!("command-item-{idx:02}-with-long-identifier")
                },
                description: format!(
                    "Execute command {idx} with a thorough description that must truncate cleanly in narrow scaled viewports without horizontal overflow"
                ),
                input: Some(CommandInputDescriptor {
                    hint: "<target-preset-or-argument>".to_owned(),
                    attachments: false,
                }),
            })
            .collect(),
    );

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let mut projection = preview();
        projection.sessions[0].commands = SessionCommandState {
            catalog: CommandCatalogState::Ready(Rc::clone(&descriptors)),
            in_flight: Vec::new(),
        };
        let (handle, view, _) = open_preview_at_scaled(cx, projection, 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        cx.update(|window, _| window.activate_window());
        settle(&mut cx);

        set_draft(&mut cx, &view, "/", 1..1);

        let popover_scroll = view
            .read_with(&cx, |view, cx| {
                view.composer
                    .as_ref()
                    .expect("Composer")
                    .read(cx)
                    .slash_popover_scroll()
                    .cloned()
            })
            .expect("slash popover scroll handle");

        cx.update(|window, _| {
            let timeline = window.find("session-timeline-content").bounds();
            let composer = window.find("session-composer-content").bounds();
            let popover = window.find("composer-command-popover").bounds();
            let card = window.find("composer-card").bounds();
            let submit = window.find("composer-submit").bounds();
            let stats = window.find("composer-stats").bounds();

            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: slash popover collapsed timeline below MIN_TIMELINE_HEIGHT: {timeline:?}"
            );
            assert!(
                popover.left() >= px(0.)
                    && popover.top() >= px(0.)
                    && popover.left() >= composer.left() - px(1.)
                    && popover.right() <= composer.right() + px(1.)
                    && popover.right() <= px(1120.5)
                    && popover.bottom() <= px(760.5),
                "scale {text_scale}: slash popover overflows 1120x760 bounds: popover={popover:?}, composer={composer:?}"
            );
            assert!(
                popover.bottom() <= card.top() + px(1.),
                "scale {text_scale}: slash popover overlaps Composer card: popover={popover:?}, card={card:?}"
            );
            assert!(
                submit.right() <= card.right() + px(1.) && submit.bottom() <= px(760.5),
                "scale {text_scale}: composer-submit clipped when slash popover is open: submit={submit:?}, card={card:?}"
            );
            assert!(
                stats.right() <= px(1120.5) && stats.bottom() <= px(760.5),
                "scale {text_scale}: composer-stats clipped when slash popover is open: {stats:?}"
            );
            assert!(
                popover_scroll.max_offset().y > px(0.),
                "scale {text_scale}: 10-command popover must scroll inside its bounded single scroll container"
            );

            let first_row = window.find("composer-command-item:permission").bounds();
            assert!(
                first_row.size.width >= px(24.) && first_row.size.height >= px(24.),
                "scale {text_scale}: command row below 24x24 hit target: {first_row:?}"
            );
            assert!(
                first_row.right() <= popover.right() + px(1.),
                "scale {text_scale}: command row overflows popover width: row={first_row:?}, popover={popover:?}"
            );
        });
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn slash_command_timeline_narrow_window_and_scaled_text_stay_within_bounds(
    cx: &mut TestAppContext,
) {
    let long_args = format!(
        "--target {} --unbroken-argument-segment-for-narrow-overflow-check",
        "workspace-segment/".repeat(12)
    );
    let long_output = [
        "Line 1: narrow viewport output preview",
        "Line 2: second preview line with details",
        "Line 3: third preview line before fold",
        "Line 4: expanded detail payload with_a_long_unbroken_token_to_verify_horizontal_containment_under_zoom",
        "Line 5: penultimate expanded status line",
        "Line 6: final narrow output line",
    ]
    .join("\n");

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let mut projection = preview();
        let session = &mut projection.sessions[0];
        session.active_turn = None;
        session.items = Rc::new(vec![
            TimelineItem::User {
                id: "u-narrow".to_owned(),
                text: "Check status".into(),
                attachments: Vec::new(),
            },
            TimelineItem::Command(CommandProjection {
                command_id: "cmd-narrow-long".to_owned(),
                name: "status".to_owned(),
                args: Some(long_args.clone()),
                status: CommandStatus::Success {
                    text: Some(long_output.as_str().into()),
                },
                source_event_seq: None,
                anchor_seq: 10,
            }),
            TimelineItem::Command(CommandProjection {
                command_id: "cmd-narrow-err".to_owned(),
                name: "permission".to_owned(),
                args: Some("unknown-super-long-preset-name".to_owned()),
                status: CommandStatus::Error {
                    text: "Permission preset \"unknown-super-long-preset-name\" is not available on this Host."
                        .into(),
                },
                source_event_seq: None,
                anchor_seq: 11,
            }),
        ]);
        session.turns = Rc::new(vec![TurnSpan {
            number: 1,
            start: 0,
            len: 1,
        }]);

        let (handle, _view, _) = open_preview_at_scaled(cx, projection, 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        cx.update(|window, _| window.activate_window());
        settle(&mut cx);

        cx.update(|window, cx| {
            let timeline = window.find("session-timeline-content").bounds();
            let item = window.find("command-item-cmd-narrow-long").bounds();
            let header = window.find("command-header-cmd-narrow-long").bounds();
            let status = window.find("command-status-cmd-narrow-long").bounds();
            let output = window.find("command-output-cmd-narrow-long").bounds();
            let toggle = window.find("command-toggle-cmd-narrow-long").bounds();
            let err_item = window.find("command-item-cmd-narrow-err").bounds();

            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: timeline below MIN_TIMELINE_HEIGHT: {timeline:?}"
            );
            for (name, bounds) in [
                ("command-item", item),
                ("command-header", header),
                ("command-status", status),
                ("command-output", output),
                ("command-toggle", toggle),
                ("command-err-item", err_item),
            ] {
                assert!(
                    bounds.left() >= timeline.left() - px(1.)
                        && bounds.right() <= timeline.right() + px(1.)
                        && bounds.right() <= px(1120.5),
                    "scale {text_scale}: {name} overflows timeline at 1120x760: {bounds:?}, timeline={timeline:?}"
                );
            }
            assert!(
                toggle.size.width >= px(24.) && toggle.size.height >= px(24.),
                "scale {text_scale}: Show output toggle below 24x24 hit target: {toggle:?}"
            );
            assert!(
                status.right() <= header.right() + px(1.),
                "scale {text_scale}: status badge clipped outside command header: status={status:?}, header={header:?}"
            );

            window.click("command-toggle-cmd-narrow-long", cx);
        });
        settle(&mut cx);

        cx.update(|window, _| {
            let timeline = window.find("session-timeline-content").bounds();
            let item = window.find("command-item-cmd-narrow-long").bounds();
            let output = window.find("command-output-cmd-narrow-long").bounds();
            let toggle = window.find("command-toggle-cmd-narrow-long");
            let toggle_bounds = toggle.bounds();
            let card = window.find("composer-card").bounds();
            let stats = window.find("composer-stats").bounds();

            assert_eq!(toggle.label(), Some("Hide output"));
            assert!(
                texts_within(window, "command-output-cmd-narrow-long")
                    .join("\n")
                    .contains("Line 6: final narrow output line"),
                "scale {text_scale}: expanded multiline output must render full bounded text"
            );
            assert!(
                item.right() <= timeline.right() + px(1.)
                    && output.right() <= timeline.right() + px(1.)
                    && toggle_bounds.right() <= timeline.right() + px(1.)
                    && toggle_bounds.right() <= px(1120.5),
                "scale {text_scale}: expanded command item overflows timeline: item={item:?}, output={output:?}, toggle={toggle_bounds:?}, timeline={timeline:?}"
            );
            assert!(
                toggle_bounds.size.width >= px(24.) && toggle_bounds.size.height >= px(24.),
                "scale {text_scale}: Hide output toggle below 24x24 hit target: {toggle_bounds:?}"
            );
            assert!(
                card.bottom() <= px(760.5) && stats.bottom() <= px(760.5),
                "scale {text_scale}: expanded command output pushed Composer/stats out of 1120x760 viewport: card={card:?}, stats={stats:?}"
            );
        });
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn compaction_timeline_narrow_window_and_scaled_text_stay_within_bounds(cx: &mut TestAppContext) {
    let multiline_summary = [
        "Summarized Turn 1 tool outputs and workspace exploration.",
        "Kept active file paths and verification steps intact.",
        "Preserved_a_long_unbroken_summary_identifier_segment_to_verify_horizontal_containment",
        "Ready to continue implementation without losing prior context.",
    ]
    .join("\n");

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let mut projection = preview();
        let session = &mut projection.sessions[0];
        session.active_turn = None;
        session.items = Rc::new(vec![
            TimelineItem::User {
                id: "u-narrow-pre".to_owned(),
                text: "Pre-compaction message".into(),
                attachments: Vec::new(),
            },
            TimelineItem::Compaction(CompactionProjection {
                compaction_id: "cmp-narrow-run".to_owned(),
                source_command_id: Some("cmd-compact-run".to_owned()),
                is_manual: true,
                status: CompactionStatus::Running,
                summary: None,
                shadowed_item_count: None,
                shadowed_token_count: None,
                anchor_seq: 10,
            }),
            TimelineItem::Compaction(CompactionProjection {
                compaction_id: "cmp-narrow-done".to_owned(),
                source_command_id: Some("cmd-compact-done".to_owned()),
                is_manual: true,
                status: CompactionStatus::Completed,
                summary: Some(multiline_summary.as_str().into()),
                shadowed_item_count: Some(14),
                shadowed_token_count: Some(24_600),
                anchor_seq: 11,
            }),
            TimelineItem::Compaction(CompactionProjection {
                compaction_id: "cmp-narrow-split".to_owned(),
                source_command_id: None,
                is_manual: false,
                status: CompactionStatus::Completed,
                summary: None,
                shadowed_item_count: None,
                shadowed_token_count: None,
                anchor_seq: 12,
            }),
            TimelineItem::Compaction(CompactionProjection {
                compaction_id: "cmp-narrow-fail".to_owned(),
                source_command_id: None,
                is_manual: false,
                status: CompactionStatus::Failed {
                    error: "Compaction request timed out while generating summary. Conversation history remains intact."
                        .to_owned(),
                },
                summary: None,
                shadowed_item_count: None,
                shadowed_token_count: None,
                anchor_seq: 13,
            }),
        ]);
        session.turns = Rc::new(vec![TurnSpan {
            number: 1,
            start: 0,
            len: 1,
        }]);

        let (handle, _view, _) = open_preview_at_scaled(cx, projection, 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        cx.update(|window, _| window.activate_window());
        settle(&mut cx);

        cx.update(|window, cx| {
            let timeline = window.find("session-timeline-content").bounds();
            let run_item = window.find("compaction-item-cmp-narrow-run").bounds();
            let done_item = window.find("compaction-item-cmp-narrow-done").bounds();
            let done_header = window.find("compaction-header-cmp-narrow-done").bounds();
            let done_status = window.find("compaction-status-cmp-narrow-done").bounds();
            let done_metrics = window.find("compaction-metrics-cmp-narrow-done").bounds();
            let done_toggle = window.find("compaction-toggle-cmp-narrow-done").bounds();
            let split_item = window.find("compaction-item-cmp-narrow-split").bounds();
            let split_hint = window.find("compaction-hint-cmp-narrow-split").bounds();
            let fail_item = window.find("compaction-item-cmp-narrow-fail").bounds();
            let fail_error = window.find("compaction-error-cmp-narrow-fail").bounds();

            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: timeline below MIN_TIMELINE_HEIGHT: {timeline:?}"
            );
            for (name, bounds) in [
                ("compaction-run", run_item),
                ("compaction-done", done_item),
                ("compaction-done-header", done_header),
                ("compaction-done-status", done_status),
                ("compaction-done-metrics", done_metrics),
                ("compaction-done-toggle", done_toggle),
                ("compaction-split", split_item),
                ("compaction-split-hint", split_hint),
                ("compaction-fail", fail_item),
                ("compaction-fail-error", fail_error),
            ] {
                assert!(
                    bounds.left() >= timeline.left() - px(1.)
                        && bounds.right() <= timeline.right() + px(1.)
                        && bounds.right() <= px(1120.5),
                    "scale {text_scale}: {name} overflows timeline at 1120x760: {bounds:?}, timeline={timeline:?}"
                );
            }
            assert!(
                done_toggle.size.width >= px(24.) && done_toggle.size.height >= px(24.),
                "scale {text_scale}: Show summary toggle below 24x24 hit target: {done_toggle:?}"
            );
            assert!(
                done_item.top() >= run_item.bottom() - px(1.)
                    && split_item.top() >= done_item.bottom() - px(1.)
                    && fail_item.top() >= split_item.bottom() - px(1.),
                "scale {text_scale}: compaction markers overlapped vertically: run={run_item:?}, done={done_item:?}, split={split_item:?}, fail={fail_item:?}"
            );
            assert!(window.try_find("compaction-toggle-cmp-narrow-split").is_none());

            window.click("compaction-toggle-cmp-narrow-done", cx);
        });
        settle(&mut cx);

        cx.update(|window, _| {
            let timeline = window.find("session-timeline-content").bounds();
            let done_item = window.find("compaction-item-cmp-narrow-done").bounds();
            let done_header = window.find("compaction-header-cmp-narrow-done").bounds();
            let done_summary = window.find("compaction-summary-cmp-narrow-done").bounds();
            let done_toggle = window.find("compaction-toggle-cmp-narrow-done");
            let done_toggle_bounds = done_toggle.bounds();
            let card = window.find("composer-card").bounds();
            let stats = window.find("composer-stats").bounds();

            assert_eq!(done_toggle.label(), Some("Hide summary"));
            assert!(
                texts_within(window, "compaction-summary-cmp-narrow-done")
                    .join("\n")
                    .contains("Ready to continue implementation without losing prior context."),
                "scale {text_scale}: expanded compaction summary must render full bounded text"
            );
            for (name, bounds) in [
                ("expanded-compaction-item", done_item),
                ("expanded-compaction-header", done_header),
                ("expanded-compaction-summary", done_summary),
                ("expanded-compaction-toggle", done_toggle_bounds),
            ] {
                assert!(
                    bounds.left() >= timeline.left() - px(1.)
                        && bounds.right() <= timeline.right() + px(1.)
                        && bounds.right() <= px(1120.5),
                    "scale {text_scale}: {name} overflows timeline after expand: {bounds:?}, timeline={timeline:?}"
                );
            }
            assert!(
                done_summary.top() >= done_header.bottom() - px(1.),
                "scale {text_scale}: expanded summary overlapped compaction header: header={done_header:?}, summary={done_summary:?}"
            );
            assert!(
                done_toggle_bounds.size.width >= px(24.)
                    && done_toggle_bounds.size.height >= px(24.),
                "scale {text_scale}: Hide summary toggle below 24x24 hit target: {done_toggle_bounds:?}"
            );
            assert!(
                card.bottom() <= px(760.5) && stats.bottom() <= px(760.5),
                "scale {text_scale}: expanded compaction pushed Composer/stats out of 1120x760 viewport: card={card:?}, stats={stats:?}"
            );
        });
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn attachment_composer_narrow_window_and_scaled_text_stay_within_bounds(cx: &mut TestAppContext) {
    use metis::client::{UploadedAttachment, UploadedFileReceipt, UploadedImageReceipt};

    use super::super::composer::DraftAttachmentStatus;

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        // Coexist draft attachments + failed retry chip + ApprovalDock + Stats at 1120x760.
        let (handle, view, _) =
            open_preview_at_scaled(cx, pending_preview(), 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        cx.update(|window, _| window.activate_window());
        settle(&mut cx);

        let composer = view
            .read_with(&cx, |view, _| view.composer.clone())
            .expect("Composer");
        let (img_id, file_id, uploading_id, failed_id) = composer.update(&mut cx, |composer, cx| {
            let img_id = composer.set_draft_attachment_for_test(
                "architecture-diagram-preview.png",
                Some("image/png".to_owned()),
                48_000,
                DraftAttachmentStatus::Ready(UploadedAttachment::Image(UploadedImageReceipt {
                    receipt_id: "rcpt-zoom-img".to_owned(),
                    image: ImageAttachmentRef {
                        attachment_id: "att-zoom-img".to_owned(),
                        media_type: "image/png".to_owned(),
                        bytes: 48_000,
                        width: 640,
                        height: 480,
                        name: Some("architecture-diagram-preview.png".to_owned()),
                        original_dimensions: None,
                    },
                })),
                cx,
            );
            let file_id = composer.set_draft_attachment_for_test(
                "super_long_unbroken_attachment_filename_for_narrow_window_validation_2026.log",
                None,
                12_800,
                DraftAttachmentStatus::Ready(UploadedAttachment::File(UploadedFileReceipt {
                    receipt_id: "rcpt-zoom-file".to_owned(),
                    file: FileAttachmentRef {
                        attachment_id: "att-zoom-file".to_owned(),
                        name: "super_long_unbroken_attachment_filename_for_narrow_window_validation_2026.log"
                            .to_owned(),
                        bytes: 12_800,
                    },
                })),
                cx,
            );
            let uploading_id = composer.set_draft_attachment_for_test(
                "uploading-trace.json",
                None,
                4_096,
                DraftAttachmentStatus::Uploading,
                cx,
            );
            let failed_id = composer.set_draft_attachment_for_test(
                "oversized-capture.png",
                Some("image/png".to_owned()),
                6_291_456,
                DraftAttachmentStatus::Failed {
                    message: "This image exceeds the maximum file size allowed by the Host. Use a smaller image."
                        .to_owned(),
                },
                cx,
            );
            (img_id, file_id, uploading_id, failed_id)
        });
        settle(&mut cx);

        cx.update(|window, _| {
            let timeline = window.find("session-timeline-content").bounds();
            let composer_bounds = window.find("session-composer-content").bounds();
            let approval = window.find("approval-dock-call-1").bounds();
            let card = window.find("composer-card").bounds();
            let strip = window.find("composer-attachments").bounds();
            let editor = window.find("composer-editor").bounds();
            let toolbar = window.find("composer-toolbar").bounds();
            let attach_btn = window.find("composer-attach").bounds();
            let submit_btn = window.find("composer-submit").bounds();
            let stats = window.find("composer-stats").bounds();

            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: draft attachments + ApprovalDock collapsed timeline below MIN_TIMELINE_HEIGHT: {timeline:?}"
            );
            assert!(
                approval.bottom() <= card.top() + px(1.),
                "scale {text_scale}: ApprovalDock overlapped Composer card: approval={approval:?}, card={card:?}"
            );
            assert!(
                strip.left() >= card.left() - px(1.)
                    && strip.right() <= card.right() + px(1.)
                    && strip.bottom() <= editor.top() + px(1.)
                    && strip.right() <= px(1120.5),
                "scale {text_scale}: attachment strip overflowed Composer card or overlapped editor: strip={strip:?}, card={card:?}, editor={editor:?}"
            );
            assert!(
                attach_btn.left() >= toolbar.left() - px(1.)
                    && attach_btn.right() <= submit_btn.left() + px(1.)
                    && submit_btn.right() <= toolbar.right() + px(1.)
                    && toolbar.right() <= composer_bounds.right() + px(1.)
                    && toolbar.right() <= px(1120.5),
                "scale {text_scale}: toolbar controls clipped or overlapped: attach={attach_btn:?}, submit={submit_btn:?}, toolbar={toolbar:?}"
            );
            assert!(
                attach_btn.size.width >= px(24.) && attach_btn.size.height >= px(24.),
                "scale {text_scale}: composer-attach below 24x24 hit target: {attach_btn:?}"
            );
            assert!(
                card.bottom() <= px(760.5) && stats.bottom() <= px(760.5),
                "scale {text_scale}: Composer card or Stats footer clipped at 1120x760: card={card:?}, stats={stats:?}"
            );
            for chip_id in [img_id, file_id, uploading_id, failed_id] {
                let chip = window
                    .find(format!("composer-attachment:{chip_id}"))
                    .bounds();
                assert!(
                    chip.left() >= strip.left() - px(1.) && chip.right() <= strip.right() + px(1.),
                    "scale {text_scale}: attachment chip {chip_id} overflowed strip horizontally: chip={chip:?}, strip={strip:?}"
                );
                let remove = window
                    .find(format!("composer-attachment-remove:{chip_id}"))
                    .bounds();
                assert!(
                    remove.size.width >= px(24.) && remove.size.height >= px(24.),
                    "scale {text_scale}: remove button for chip {chip_id} below 24x24: {remove:?}"
                );
            }
            let retry = window
                .find(format!("composer-attachment-retry:{failed_id}"))
                .bounds();
            assert!(
                retry.size.width >= px(24.) && retry.size.height >= px(24.),
                "scale {text_scale}: retry button below 24x24: {retry:?}"
            );
        });
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn attachment_timeline_narrow_window_and_scaled_text_stay_within_bounds(cx: &mut TestAppContext) {
    use std::sync::Arc;

    use gpui_kit::{Image, ImageFormat};
    use metis::client::{FileAttachmentRef, ImageAttachmentRef};

    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    let ready_img = Arc::new(Image::from_bytes(ImageFormat::Png, TINY_PNG.to_vec()));
    let img_only = ImageAttachmentRef {
        attachment_id: "sha256:narrow-only-img".to_owned(),
        media_type: "image/png".to_owned(),
        bytes: 18_432,
        width: 1280,
        height: 720,
        name: Some("narrow_attachment_only_screenshot_2026.png".to_owned()),
        original_dimensions: None,
    };
    let img_offloaded = ImageAttachmentRef {
        attachment_id: "sha256:narrow-offloaded-img".to_owned(),
        media_type: "image/png".to_owned(),
        bytes: 98_304,
        width: 1920,
        height: 1080,
        name: Some(
            "super_long_unbroken_timeline_image_attachment_name_with\u{202E}bidi_2026_final.png"
                .to_owned(),
        ),
        original_dimensions: None,
    };
    let img_failed = ImageAttachmentRef {
        attachment_id: "sha256:narrow-failed-img".to_owned(),
        media_type: "image/png".to_owned(),
        bytes: 65_536,
        width: 800,
        height: 600,
        name: Some("failed_render_capture_with_long_name_2026.png".to_owned()),
        original_dimensions: None,
    };
    let file_long = FileAttachmentRef {
        attachment_id: "sha256:narrow-file-log".to_owned(),
        name: "very_long_unbroken_diagnostic_trace_bundle_for_narrow_window_zoom_2026.log"
            .to_owned(),
        bytes: 2_621_440,
    };

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let mut projection = preview();
        projection.sessions[0].items = Rc::new(vec![
            TimelineItem::User {
                id: "u-narrow-only".to_owned(),
                text: Rc::from(""),
                attachments: vec![UserAttachmentProjection::Image {
                    attachment: img_only.clone(),
                    image_index: 0,
                    offloaded: false,
                }],
            },
            TimelineItem::User {
                id: "u-narrow-mixed".to_owned(),
                text: Rc::from("Review these captures alongside the trace log"),
                attachments: vec![
                    UserAttachmentProjection::Image {
                        attachment: img_offloaded.clone(),
                        image_index: 0,
                        offloaded: true,
                    },
                    UserAttachmentProjection::Image {
                        attachment: img_failed.clone(),
                        image_index: 1,
                        offloaded: false,
                    },
                    UserAttachmentProjection::File(file_long.clone()),
                ],
            },
        ]);
        projection.sessions[0].turns = Rc::new(Vec::new());

        let (handle, view, _) = open_preview_at_scaled(cx, projection, 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        cx.update(|window, _| window.activate_window());

        let key = session("one");
        view.update(&mut cx, |workbench, cx| {
            workbench.set_attachment_image_state_for_test(
                &key,
                &img_only.attachment_id,
                AttachmentLoadState::Ready(Arc::clone(&ready_img)),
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
                AttachmentLoadState::Failed(
                    "Could not fetch image attachment from Host; retry when connection stabilizes."
                        .to_owned(),
                ),
                cx,
            );
        });
        settle(&mut cx);

        cx.update(|window, cx| {
            let timeline = window.find("session-timeline-content").bounds();
            let composer = window.find("session-composer-content").bounds();
            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: timeline fell below MIN_TIMELINE_HEIGHT: {timeline:?}"
            );
            assert!(
                composer.bottom() <= px(760.5),
                "scale {text_scale}: composer clipped at 1120x760: {composer:?}"
            );
            assert!(
                window.try_find("user-message-text-u-narrow-only").is_none(),
                "scale {text_scale}: attachment-only message must omit text node"
            );

            let only_bubble = window.find("user-message-u-narrow-only").bounds();
            let only_trigger = window
                .find("user-attachment-image-preview:u-narrow-only:0")
                .bounds();
            assert!(
                only_bubble.left() >= timeline.left() - px(1.)
                    && only_bubble.right() <= timeline.right() + px(1.)
                    && only_bubble.right() <= px(1120.5),
                "scale {text_scale}: attachment-only bubble overflowed timeline: {only_bubble:?} vs {timeline:?}"
            );
            assert!(
                only_trigger.left() >= only_bubble.left() - px(1.)
                    && only_trigger.right() <= only_bubble.right() + px(1.)
                    && only_trigger.size.width >= px(24.)
                    && only_trigger.size.height >= px(24.),
                "scale {text_scale}: attachment-only preview trigger clipped or below 24x24: {only_trigger:?} vs {only_bubble:?}"
            );

            let mixed_bubble = window.find("user-message-u-narrow-mixed").bounds();
            let mixed_text = window.find("user-message-text-u-narrow-mixed").bounds();
            let mixed_strip = window
                .find("user-message-attachments-u-narrow-mixed")
                .bounds();
            let offloaded_tile = window
                .find("user-attachment-image:u-narrow-mixed:0")
                .bounds();
            let offloaded_badge = window
                .find("user-attachment-image-offloaded:u-narrow-mixed:0")
                .bounds();
            let offloaded_trigger = window
                .find("user-attachment-image-preview:u-narrow-mixed:0")
                .bounds();
            let failed_tile = window
                .find("user-attachment-image:u-narrow-mixed:1")
                .bounds();
            let retry_btn = window
                .find("user-attachment-image-retry:u-narrow-mixed:1")
                .bounds();
            let file_card = window
                .find("user-attachment-file:u-narrow-mixed:2")
                .bounds();

            assert!(
                mixed_bubble.left() >= timeline.left() - px(1.)
                    && mixed_bubble.right() <= timeline.right() + px(1.)
                    && mixed_bubble.right() <= px(1120.5),
                "scale {text_scale}: mixed bubble overflowed timeline: {mixed_bubble:?} vs {timeline:?}"
            );
            assert!(
                mixed_text.bottom() <= mixed_strip.top() + px(1.),
                "scale {text_scale}: mixed text overlapped attachment strip: {mixed_text:?} vs {mixed_strip:?}"
            );
            for (name, child) in [
                ("offloaded_tile", offloaded_tile),
                ("offloaded_badge", offloaded_badge),
                ("offloaded_trigger", offloaded_trigger),
                ("failed_tile", failed_tile),
                ("retry_btn", retry_btn),
                ("file_card", file_card),
            ] {
                assert!(
                    child.left() >= mixed_bubble.left() - px(1.)
                        && child.right() <= mixed_bubble.right() + px(1.)
                        && child.right() <= px(1120.5),
                    "scale {text_scale}: {name} overflowed mixed bubble: {child:?} vs {mixed_bubble:?}"
                );
            }
            assert!(
                offloaded_trigger.size.width >= px(24.)
                    && offloaded_trigger.size.height >= px(24.)
                    && retry_btn.size.width >= px(24.)
                    && retry_btn.size.height >= px(24.),
                "scale {text_scale}: interactive attachment controls below 24x24: trigger={offloaded_trigger:?}, retry={retry_btn:?}"
            );

            // Open centered Layer-4 image preview Dialog and check narrow viewport bounds.
            window.click("user-attachment-image-preview:u-narrow-mixed:0", cx);
        });
        settle(&mut cx);

        cx.update(|window, cx| {
            let surface = window.find("surface").bounds();
            let header = window.find("image-preview-header").bounds();
            let offloaded = window.find("image-preview-offloaded").bounds();
            let body = window.find("image-preview-body").bounds();
            let preview_img = window.find("image-preview-image").bounds();
            let close_btn = window.find("image-preview-close").bounds();

            assert!(
                surface.left() >= px(0.)
                    && surface.top() >= px(0.)
                    && surface.right() <= px(1120.5)
                    && surface.bottom() <= px(760.5),
                "scale {text_scale}: image preview Dialog overflowed 1120x760 viewport: {surface:?}"
            );
            assert!(
                header.right() <= surface.right() + px(1.)
                    && offloaded.right() <= surface.right() + px(1.)
                    && body.right() <= surface.right() + px(1.)
                    && preview_img.right() <= body.right() + px(1.)
                    && preview_img.bottom() <= body.bottom() + px(1.)
                    && header.bottom() <= body.top() + px(1.)
                    && body.bottom() <= close_btn.top() + px(1.)
                    && close_btn.right() <= surface.right() + px(1.)
                    && close_btn.bottom() <= surface.bottom() + px(1.),
                "scale {text_scale}: image preview Dialog children clipped or overlapped: surface={surface:?}, header={header:?}, body={body:?}, img={preview_img:?}, close={close_btn:?}"
            );
            assert!(
                close_btn.size.width >= px(24.) && close_btn.size.height >= px(24.),
                "scale {text_scale}: preview close button below 24x24: {close_btn:?}"
            );
            window.click("image-preview-close", cx);
        });
        settle(&mut cx);
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn file_reference_popover_narrow_window_and_scaled_text_stay_within_bounds(
    cx: &mut TestAppContext,
) {
    use metis::client::{FileReferenceCandidate, FileReferenceKind};

    let candidates: Vec<FileReferenceCandidate> = (1..=12)
        .map(|idx| {
            if idx % 3 == 1 {
                FileReferenceCandidate {
                    path: format!(
                        "crates/metis/src/workbench/session/nested_directory_{idx:02}_with_very_long_segment_name"
                    ),
                    kind: FileReferenceKind::Directory,
                }
            } else {
                FileReferenceCandidate {
                    path: format!(
                        "crates/metis/src/workbench/session/long module path {idx:02}/composer_file_reference_candidate_{idx:02}.rs"
                    ),
                    kind: FileReferenceKind::File,
                }
            }
        })
        .collect();
    let first_dir_id = format!("composer-file-ref-item:{}", candidates[0].path);
    let first_file_id = format!("composer-file-ref-item:{}", candidates[1].path);

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let (handle, view, _) = open_preview_at_scaled(cx, preview(), 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        cx.update(|window, _| window.activate_window());
        settle(&mut cx);

        let composer = view
            .read_with(&cx, |view, _| view.composer.clone())
            .expect("Composer");
        let list_for_provider = candidates.clone();
        cx.update(|_, cx| {
            composer.update(cx, |composer, _| {
                composer.set_file_reference_provider_for_test(Rc::new(move |_, _, _| {
                    gpui_kit::Task::ready(Ok(list_for_provider.clone()))
                }));
            });
        });

        set_draft(&mut cx, &view, "Review @crates/metis", 20..20);

        let popover_scroll = composer
            .read_with(&cx, |composer, _| {
                composer.file_ref_popover_scroll().cloned()
            })
            .expect("file-reference popover scroll handle");

        cx.update(|window, _| {
            let timeline = window.find("session-timeline-content").bounds();
            let composer_bounds = window.find("session-composer-content").bounds();
            let popover = window.find("composer-file-ref-popover").bounds();
            let card = window.find("composer-card").bounds();
            let submit = window.find("composer-submit").bounds();
            let stats = window.find("composer-stats").bounds();

            assert!(
                timeline.size.height >= px(MIN_TIMELINE_HEIGHT - 1.),
                "scale {text_scale}: file-reference popover collapsed timeline below MIN_TIMELINE_HEIGHT: {timeline:?}"
            );
            assert!(
                popover.left() >= px(0.)
                    && popover.top() >= px(0.)
                    && popover.left() >= composer_bounds.left() - px(1.)
                    && popover.right() <= composer_bounds.right() + px(1.)
                    && popover.right() <= px(1120.5)
                    && popover.bottom() <= px(760.5),
                "scale {text_scale}: file-reference popover overflows 1120x760 bounds: popover={popover:?}, composer={composer_bounds:?}"
            );
            assert!(
                popover.bottom() <= card.top() + px(1.),
                "scale {text_scale}: file-reference popover overlaps Composer card: popover={popover:?}, card={card:?}"
            );
            assert!(
                submit.right() <= card.right() + px(1.) && submit.bottom() <= px(760.5),
                "scale {text_scale}: composer-submit clipped when file-reference popover is open: submit={submit:?}, card={card:?}"
            );
            assert!(
                stats.right() <= px(1120.5) && stats.bottom() <= px(760.5),
                "scale {text_scale}: composer-stats clipped when file-reference popover is open: {stats:?}"
            );
            assert!(
                popover_scroll.max_offset().y > px(0.),
                "scale {text_scale}: 12-item file-reference popover must scroll inside its bounded single scroll container"
            );

            for (kind, row_id) in [("directory", first_dir_id.clone()), ("file", first_file_id.clone())] {
                let row = window.find(row_id).bounds();
                assert!(
                    row.size.width >= px(24.) && row.size.height >= px(24.),
                    "scale {text_scale}: {kind} row below 24x24 hit target: {row:?}"
                );
                assert!(
                    row.left() >= popover.left() - px(1.)
                        && row.right() <= popover.right() + px(1.),
                    "scale {text_scale}: {kind} row overflows popover width: row={row:?}, popover={popover:?}"
                );
            }
        });
    }
}

#[gpui_kit::test]
fn file_reference_timeline_narrow_window_and_scaled_text_stay_within_bounds(
    cx: &mut TestAppContext,
) {
    use metis::client::FileAttachmentRef;

    let file_attachment = FileAttachmentRef {
        attachment_id: "sha256:narrow-file-ref-coexist".to_owned(),
        name: "long_attached_report_for_file_reference_coexistence_check.txt".to_owned(),
        bytes: 48_128,
    };

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let mut projection = preview();
        projection.sessions[0].items = Rc::new(vec![TimelineItem::User {
            id: "u-narrow-refs".to_owned(),
            text: Rc::from(
                "Compare @crates/metis/src/workbench/session/very_long_file_reference_module_name_for_narrow_overflow_verification.rs with @\"docs/architecture guides/long file reference path with spaces for narrow viewport verification.md\" inside @packages/metis-host/src/nested/deep_directory_segment_for_narrow_viewport_check/ and @src/main.rs",
            ),
            attachments: vec![UserAttachmentProjection::File(file_attachment.clone())],
        }]);
        projection.sessions[0].turns = Rc::new(Vec::new());

        let (handle, _view, _) = open_preview_at_scaled(cx, projection, 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        cx.update(|window, _| window.activate_window());
        settle(&mut cx);

        cx.update(|window, _| {
            let timeline = window.find("session-timeline-content").bounds();
            let bubble = window.find("user-message-u-narrow-refs").bounds();
            let text = window.find("user-message-text-u-narrow-refs").bounds();
            let ref_strip = window.find("user-file-refs:u-narrow-refs").bounds();
            let att_strip = window.find("user-message-attachments-u-narrow-refs").bounds();
            let long_file_chip = window
                .find("user-file-ref-file:u-narrow-refs:0")
                .bounds();
            let quoted_file_chip = window
                .find("user-file-ref-file:u-narrow-refs:1")
                .bounds();
            let long_dir_chip = window
                .find("user-file-ref-dir:u-narrow-refs:2")
                .bounds();
            let short_file_chip = window
                .find("user-file-ref-file:u-narrow-refs:3")
                .bounds();
            let attachment_card = window
                .find("user-attachment-file:u-narrow-refs:0")
                .bounds();

            assert!(
                bubble.left() >= timeline.left() - px(1.)
                    && bubble.right() <= timeline.right() + px(1.)
                    && bubble.right() <= px(1120.5),
                "scale {text_scale}: user bubble overflowed timeline: {bubble:?} vs {timeline:?}"
            );
            assert!(
                text.bottom() <= ref_strip.top() + px(1.),
                "scale {text_scale}: user text overlapped file-reference chip strip: {text:?} vs {ref_strip:?}"
            );
            assert!(
                ref_strip.bottom() <= att_strip.top() + px(1.),
                "scale {text_scale}: file-reference chip strip overlapped attachment strip: {ref_strip:?} vs {att_strip:?}"
            );

            for (name, child) in [
                ("ref_strip", ref_strip),
                ("long_file_chip", long_file_chip),
                ("quoted_file_chip", quoted_file_chip),
                ("long_dir_chip", long_dir_chip),
                ("short_file_chip", short_file_chip),
                ("attachment_card", attachment_card),
            ] {
                assert!(
                    child.size.width > px(24.) && child.size.height > px(12.),
                    "scale {text_scale}: {name} collapsed unexpectedly: {child:?}"
                );
                assert!(
                    child.left() >= bubble.left() - px(1.)
                        && child.right() <= bubble.right() + px(1.)
                        && child.right() <= px(1120.5),
                    "scale {text_scale}: {name} overflowed user bubble: {child:?} vs {bubble:?}"
                );
            }
        });
    }
}

#[gpui_kit::test]
#[allow(clippy::too_many_lines)]
fn review_rail_diff_budget_narrow_window_and_scaled_text_stay_within_bounds(
    cx: &mut TestAppContext,
) {
    use metis::{
        client::{GitDiffFileResponse, GitStatusEntry},
        session_transport::{WorkspaceDiffMode, WorkspaceDiffOverview},
    };

    let tracked_path =
        "crates/metis/src/workbench/session/large_generated_diff_module_for_narrow_check.rs";
    let untracked_binary_path =
        "assets/fixtures/untracked_binary_snapshot_artifact_for_narrow_check.bin";
    let untracked_text_path =
        "docs/untracked_notes/new_architecture_draft_for_narrow_viewport_verification.md";
    let truncated_patch = format!(
        concat!(
            "diff --git a/{p} b/{p}\n",
            "index 1111111..2222222 100644\n",
            "--- a/{p}\n",
            "+++ b/{p}\n",
            "@@ -1 +1,2 @@\n",
            "-const PREVIOUS_LIMIT: usize = 512;\n",
            "+const CURRENT_LIMIT: usize = 1024;\n",
            "+const PREVIEW_ONLY: bool = true;\n",
        ),
        p = tracked_path
    );

    for text_scale in [1.0_f32, 1.25_f32, 1.5_f32] {
        let (handle, view, intents) =
            open_preview_at_scaled(cx, preview(), 1120., 760., text_scale);
        let mut cx = visual(handle, cx);
        cx.update(|window, _| window.activate_window());
        settle(&mut cx);

        cx.update(|window, cx| window.click("worktree-diff", cx));
        settle(&mut cx);
        let request_id = match intents.borrow().as_slice() {
            [SessionIntent::GitDiff { request_id, .. }] => *request_id,
            intents => panic!("scale {text_scale}: expected one GitDiff intent, got {intents:?}"),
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
                actual_bytes: Some(917_504),
            },
            entries: vec![
                GitStatusEntry {
                    path: tracked_path.to_owned(),
                    index_status: ' ',
                    worktree_status: 'M',
                    orig_path: None,
                },
                GitStatusEntry {
                    path: untracked_binary_path.to_owned(),
                    index_status: '?',
                    worktree_status: '?',
                    orig_path: None,
                },
                GitStatusEntry {
                    path: untracked_text_path.to_owned(),
                    index_status: '?',
                    worktree_status: '?',
                    orig_path: None,
                },
            ],
        };
        cx.update(|_, cx| {
            review.update(cx, |review, cx| {
                let _ = review.complete_overview(request_id, Ok(overview), cx);
                review.complete_file_diff(
                    request_id,
                    tracked_path,
                    Ok(GitDiffFileResponse {
                        patch: truncated_patch.clone(),
                        truncated: true,
                        binary: false,
                        untracked: false,
                        total_bytes: Some(917_504),
                        limit_bytes: Some(524_288),
                    }),
                    cx,
                );
            });
        });
        settle(&mut cx);

        // 1. Verify BudgetFallback banner + untracked file rows + truncated diff banner + Copy path
        //    stay within 1120x760 and ReviewRail bounds without overflow, overlap, or sub-24x24 buttons.
        cx.update(|window, cx| {
            let navigation = window.find("session-navigation").bounds();
            let chat = window.find("session-chat-region").bounds();
            let rail = window.find("session-review-rail").bounds();
            let header = window.find("review-rail-header").bounds();
            let close_btn = window.find("review-rail-close").bounds();
            let budget = window.find("review-rail-budget-banner").bounds();
            let files = window.find("review-rail-files").bounds();
            let diff = window.find("review-rail-diff").bounds();
            let truncated = window.find("worktree-diff-truncated-banner").bounds();
            let copy_btn = window.find("review-copy-path").bounds();
            let content = window.find("worktree-diff-content").bounds();

            assert_eq!(navigation.size.width, px(240.));
            assert!(
                chat.size.width >= px(480.),
                "scale {text_scale}: chat width dropped below 480px floor: {chat:?}"
            );
            assert_eq!(rail.size.width, px(360.));
            assert_eq!(rail.origin.x, chat.right() + px(16.));
            assert!(
                rail.left() >= px(0.)
                    && rail.top() >= px(0.)
                    && rail.right() <= px(1120.5)
                    && rail.bottom() <= px(760.5),
                "scale {text_scale}: ReviewRail overflows 1120x760: {rail:?}"
            );

            assert!(
                header.bottom() <= budget.top() + px(1.)
                    && budget.bottom() <= files.top() + px(1.)
                    && files.bottom() <= diff.top() + px(1.)
                    && truncated.bottom() <= content.top() + px(1.),
                "scale {text_scale}: ReviewRail sections overlapped vertically: header={header:?}, budget={budget:?}, files={files:?}, diff={diff:?}, truncated={truncated:?}, content={content:?}"
            );

            for (name, bounds) in [
                ("review-rail-header", header),
                ("review-rail-close", close_btn),
                ("review-rail-budget-banner", budget),
                ("review-rail-files", files),
                ("review-rail-diff", diff),
                ("worktree-diff-truncated-banner", truncated),
                ("review-copy-path", copy_btn),
                ("worktree-diff-content", content),
            ] {
                assert!(
                    bounds.left() >= rail.left() - px(1.)
                        && bounds.right() <= rail.right() + px(1.)
                        && bounds.right() <= px(1120.5)
                        && bounds.bottom() <= px(760.5),
                    "scale {text_scale}: {name} overflowed ReviewRail at 1120x760: {bounds:?} vs rail={rail:?}"
                );
            }

            // Check tracked + untracked file rows for horizontal containment, non-overlap, and >= 24x24 hit target.
            for (index, trailing_id) in [
                (0usize, "review-file-0-counts"),
                (1usize, "review-file-1-untracked"),
                (2usize, "review-file-2-untracked"),
            ] {
                let row = window.find(format!("review-file-{index}")).bounds();
                let status = window.find(format!("review-file-{index}-status")).bounds();
                let path = window.find(format!("review-file-{index}-path")).bounds();
                let trailing = window.find(trailing_id).bounds();
                assert!(
                    row.left() >= files.left() - px(1.)
                        && row.right() <= files.right() + px(1.)
                        && row.right() <= rail.right() + px(1.),
                    "scale {text_scale}: review-file-{index} overflowed rail: row={row:?}, files={files:?}"
                );
                assert!(
                    status.right() <= path.left() + px(1.)
                        && path.right() <= trailing.left() + px(1.)
                        && trailing.right() <= row.right() + px(1.),
                    "scale {text_scale}: review-file-{index} cells overlapped or clipped: status={status:?}, path={path:?}, trailing={trailing:?}, row={row:?}"
                );
                assert!(
                    row.size.width >= px(24.) && row.size.height >= px(24.),
                    "scale {text_scale}: review-file-{index} below 24x24 hit target: {row:?}"
                );
            }

            for (name, btn) in [
                ("review-rail-close", close_btn),
                ("review-copy-path", copy_btn),
            ] {
                assert!(
                    btn.size.width >= px(24.) && btn.size.height >= px(24.),
                    "scale {text_scale}: {name} below 24x24 hit target: {btn:?}"
                );
            }

            // 2. Switch to untracked binary file and inspect binary panel bounds.
            window.click("review-file-1", cx);
        });
        settle(&mut cx);

        cx.update(|_, cx| {
            review.update(cx, |review, cx| {
                review.complete_file_diff(
                    request_id,
                    untracked_binary_path,
                    Ok(GitDiffFileResponse {
                        patch: String::new(),
                        truncated: false,
                        binary: true,
                        untracked: true,
                        total_bytes: Some(262_144),
                        limit_bytes: Some(524_288),
                    }),
                    cx,
                );
            });
        });
        settle(&mut cx);

        cx.update(|window, cx| {
            let rail = window.find("session-review-rail").bounds();
            let files = window.find("review-rail-files").bounds();
            let binary = window.find("worktree-diff-binary").bounds();
            let copy_btn = window.find("review-copy-path").bounds();

            assert!(
                binary.top() >= files.bottom() - px(1.)
                    && binary.left() >= rail.left() - px(1.)
                    && binary.right() <= rail.right() + px(1.)
                    && binary.right() <= px(1120.5)
                    && binary.bottom() <= px(760.5),
                "scale {text_scale}: binary panel overflowed ReviewRail or overlapped files: binary={binary:?}, files={files:?}, rail={rail:?}"
            );
            assert!(
                copy_btn.left() >= binary.left() - px(1.)
                    && copy_btn.right() <= binary.right() + px(1.)
                    && copy_btn.bottom() <= binary.bottom() + px(1.)
                    && copy_btn.size.width >= px(24.)
                    && copy_btn.size.height >= px(24.),
                "scale {text_scale}: binary Copy path button clipped or below 24x24: copy={copy_btn:?}, binary={binary:?}"
            );

            window.click("review-copy-path", cx);
        });
        settle(&mut cx);

        cx.update(|window, _| {
            let rail = window.find("session-review-rail").bounds();
            let copy_btn = window.find("review-copy-path").bounds();
            let feedback = window.find("review-copy-path-feedback").bounds();
            assert!(
                copy_btn.right() <= feedback.left() + px(1.)
                    && feedback.right() <= rail.right() + px(1.)
                    && feedback.bottom() <= px(760.5),
                "scale {text_scale}: Path copied feedback overlapped or overflowed ReviewRail: copy={copy_btn:?}, feedback={feedback:?}, rail={rail:?}"
            );
        });
    }
}
