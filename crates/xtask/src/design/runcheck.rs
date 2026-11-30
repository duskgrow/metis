//! Run-level evidence checks behind `design check --run`.
//!
//! A pattern run is complete only when the selected direction has four
//! deterministic state captures, a recorded pick, the structural gates, a
//! polish log, and (before promotion) an isolated review. `design check` without
//! `--run` still validates the committed golden index.

use std::{fmt::Write as _, fs, path::Path};

use super::{
    hash,
    json::{self, Value},
};

pub(super) const REVIEW_DIMENSIONS: [&str; 6] = [
    "hierarchy",
    "density",
    "alignment",
    "states",
    "copy",
    "a11y",
];

type Issue = (String, String, String);

#[allow(clippy::too_many_lines)]
pub(super) fn validate(root: &Path, slug: &str, require_review: bool) -> Result<(), String> {
    let run = super::state::run_dir(root, slug);
    if !run.is_dir() {
        return Err(format!(
            "missing: run {slug:?} at {}\nrun: cargo run -q -p xtask -- design new {slug} --surface workbench --kind pattern",
            run.display()
        ));
    }
    let state_path = run.join("state.json");
    let state = super::state::State::load(&state_path)?;
    if state.artifact("capture").is_none() {
        return Err(format!(
            "missing: a capture for run {slug:?} (the brief or required states changed)\nrun: cargo run -q -p xtask -- design capture --run {slug} --all-states"
        ));
    }
    let pattern = state.kind == "pattern";
    let mut issues = Vec::new();
    check_brief(&run, &state, &mut issues);
    check_states(&run, &state, &mut issues);
    if !pattern {
        return if issues.is_empty() {
            Ok(())
        } else {
            report(&issues)
        };
    }
    check_state_distinctness(&run, &state, &mut issues);
    let pick = check_pick(&run, &mut issues);
    check_gates(&run, &state, &mut issues);
    check_polish(&run, require_review, &mut issues);
    check_before_after(&run, pick.as_ref(), &mut issues);
    check_review(&run, require_review, &mut issues);
    if issues.is_empty() {
        return Ok(());
    }
    report(&issues)
}

fn check_brief(run: &Path, state: &super::state::State, issues: &mut Vec<Issue>) {
    let brief = run.join("brief.md");
    if !brief.is_file() {
        push(
            issues,
            "brief.md",
            "missing file",
            "write the brief, then recapture",
        );
        return;
    }
    if let Some(recorded) = state.artifact("brief") {
        match hash::sha256_file(&brief) {
            Ok(actual) if actual == recorded.sha256 => {}
            Ok(actual) => push(
                issues,
                "brief.md",
                format!(
                    "sha256 {actual} does not match state.json {}",
                    recorded.sha256
                ),
                format!(
                    "restore brief.md, or refresh the recorded hash: cargo run -q -p xtask -- design new {} --refresh-brief",
                    state.slug
                ),
            ),
            Err(error) => push(issues, "brief.md", error, "make the brief readable"),
        }
    }
}

#[allow(clippy::too_many_lines)]
fn check_states(run: &Path, state: &super::state::State, issues: &mut Vec<Issue>) {
    for name in &state.required_states {
        let directory = run.join("states").join(name);
        for file in [
            "shot.png",
            "shot-1.png",
            "shot-2.png",
            "elements.json",
            "bounds.txt",
            "meta.json",
        ] {
            if !directory.join(file).is_file() {
                push(
                    issues,
                    &format!("states/{name}/{file}"),
                    "missing capture artifact",
                    format!(
                        "cargo run -q -p xtask -- design capture --run {} --all-states",
                        state.slug
                    ),
                );
            }
        }
        if !directory.join("shot.png").is_file() {
            continue;
        }
        match (
            hash::sha256_file(&directory.join("shot-1.png")),
            hash::sha256_file(&directory.join("shot-2.png")),
            hash::sha256_file(&directory.join("shot.png")),
        ) {
            (Ok(first), Ok(second), Ok(shot)) => {
                if first != second {
                    push(
                        issues,
                        &format!("states/{name}"),
                        "the two captures differ",
                        "fix nondeterminism; a state must render the same bytes twice",
                    );
                }
                if shot != first {
                    push(
                        issues,
                        &format!("states/{name}"),
                        "shot.png does not match shot-1.png",
                        "re-run capture",
                    );
                }
            }
            _ => push(
                issues,
                &format!("states/{name}"),
                "capture hashes are unreadable",
                "re-run capture",
            ),
        }
        let meta = read_json(&directory.join("meta.json"));
        match meta {
            Ok(meta) => {
                if meta.get("state").and_then(Value::as_str) != Some(name.as_str()) {
                    push(
                        issues,
                        &format!("states/{name}/meta.json"),
                        "state does not match its directory",
                        "re-capture the state",
                    );
                }
                if !meta
                    .get("deterministic")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    push(
                        issues,
                        &format!("states/{name}/meta.json"),
                        "deterministic is not true",
                        "fix the renderer or the capture loop",
                    );
                }
                if let Some(size) = size(&meta)
                    && size != (1440., 900.)
                {
                    push(
                        issues,
                        &format!("states/{name}/meta.json"),
                        format!("captured at {}x{}, expected 1440x900", size.0, size.1),
                        "re-capture the run at the standard size",
                    );
                }
                if text_scale(&meta).is_some_and(|scale| (scale - 1.0).abs() > f64::EPSILON) {
                    push(
                        issues,
                        &format!("states/{name}/meta.json"),
                        "text scale is not 1.0",
                        "re-capture the promoted states without --text-scale",
                    );
                }
            }
            Err(error) => push(
                issues,
                &format!("states/{name}/meta.json"),
                error,
                "re-run capture",
            ),
        }
        check_state_semantics(run, state, name, issues);
    }
}

fn check_state_semantics(
    run: &Path,
    run_state: &super::state::State,
    state: &str,
    issues: &mut Vec<Issue>,
) {
    let elements = match load_elements(&run.join("states").join(state).join("elements.json")) {
        Ok(elements) => elements,
        Err(error) => {
            push(issues, &format!("states/{state}"), error, "re-run capture");
            return;
        }
    };
    let dock = find_surface(&elements, &run_state.slug);
    if run_state.surface != "approval" {
        if dock.is_none() {
            push(
                issues,
                &format!("states/{state}"),
                format!("the {} surface is absent", run_state.slug),
                "capture this state with the surface visible",
            );
        }
        return;
    }
    match state {
        "pending" => {
            let Some(_dock) = dock else {
                push(
                    issues,
                    "states/pending",
                    "no element is registered under an approval-dock id",
                    "capture the pending approval state again",
                );
                return;
            };
            if find_named(&elements, "approval-allow-").is_none() {
                push(
                    issues,
                    "states/pending",
                    "the allow action is missing",
                    "capture the pending approval state again",
                );
            } else if disabled(find_named(&elements, "approval-allow-").unwrap()) == Some(true) {
                push(
                    issues,
                    "states/pending",
                    "the allow action is disabled while the approval is pending",
                    "reconnect the fixture or re-capture",
                );
            }
            if find_named(&elements, "approval-unavailable-").is_some() {
                push(
                    issues,
                    "states/pending",
                    "a pending approval shows an unavailable notice",
                    "clear the notice when the decision is answerable",
                );
            }
        }
        "stale" | "offline" => {
            if dock.is_none() {
                push(
                    issues,
                    &format!("states/{state}"),
                    "the dock is absent; the pilot requires this state to show it",
                    "keep the approval visible and explain why it is unavailable",
                );
            }
            for action in ["approval-allow-", "approval-reject-"] {
                match find_named(&elements, action) {
                    Some(element) if disabled(element) == Some(true) => {}
                    _ => push(
                        issues,
                        &format!("states/{state}"),
                        format!("{action} is not disabled"),
                        "stale/offline decisions must not be actionable",
                    ),
                }
            }
            if find_named(&elements, "approval-unavailable-").is_none() {
                push(
                    issues,
                    &format!("states/{state}"),
                    "no visible reason for the disabled decision",
                    "render the unavailable notice next to the actions",
                );
            }
        }
        "decided" if dock.is_some() => {
            push(
                issues,
                "states/decided",
                "the dock is still present after the decision",
                "decided results belong to the tool card, not the dock",
            );
        }
        _ => {}
    }
}

fn check_gates(run: &Path, state: &super::state::State, issues: &mut Vec<Issue>) {
    if state.surface == "approval" {
        check_spine(&run.join("states").join("pending"), &state.slug, issues);
    }
    check_min_window(run, &state.slug, issues);
    for (scale, percent) in [("1.25", "125"), ("1.5", "150")] {
        check_text_scale(run, percent, scale, &state.slug, issues);
    }
}

/// Pattern surfaces other than the approval dock must express each required
/// state in their own visible text. The approval dock keeps its stronger
/// state semantics above; this is the portable gate.
fn check_state_distinctness(run: &Path, state: &super::state::State, issues: &mut Vec<Issue>) {
    if state.surface == "approval" {
        return;
    }
    let mut texts = Vec::new();
    for name in &state.required_states {
        let path = run.join("states").join(name).join("elements.json");
        let Ok(elements) = load_elements(&path) else {
            continue;
        };
        let Some(surface) = find_surface(&elements, &state.slug) else {
            continue;
        };
        let root = last_path(surface).unwrap_or_default().to_owned();
        let mut labels = elements
            .iter()
            .filter(|element| {
                path_contains(element, &root) && role(element) == Some("Label") && visible(element)
            })
            .filter_map(|element| element.get("value").and_then(Value::as_str))
            .map(str::to_owned)
            .collect::<Vec<_>>();
        labels.sort();
        if !labels.is_empty() {
            texts.push((name.clone(), labels));
        }
    }
    for (index, (left_name, left)) in texts.iter().enumerate() {
        for (right_name, right) in texts.iter().skip(index + 1) {
            if left == right {
                push(
                    issues,
                    &format!("states/{left_name} vs states/{right_name}"),
                    "the surface renders the same visible text in both states",
                    "express the state in the surface text, not only in color (STA-08)",
                );
            }
        }
    }
}

fn check_spine(directory: &Path, slug: &str, issues: &mut Vec<Issue>) {
    let Ok(elements) = load_elements(&directory.join("elements.json")) else {
        return;
    };
    let Some(dock) = find_surface(&elements, slug) else {
        return;
    };
    let dock_id = last_path(dock).unwrap_or_default().to_owned();
    let dock_bounds = bounds(dock);
    let mut left: Option<f64> = None;
    let mut buttons = 0usize;
    let mut right = f64::MIN;
    for element in &elements {
        if !path_contains(element, &dock_id) {
            continue;
        }
        match role(element) {
            Some("Label") => {
                if let Some((x, _, _, _)) = bounds(element) {
                    match left {
                        None => left = Some(x),
                        Some(expected) if (x - expected).abs() <= 0.01 => {}
                        Some(expected) => push(
                            issues,
                            "states/pending",
                            format!(
                                "dock text starts at x={x}, expected {expected}; the left spine drifted"
                            ),
                            "align every dock row to one left edge (LAY-02)",
                        ),
                    }
                }
            }
            Some("Button") => {
                buttons += 1;
                if let Some((x, _, width, height)) = bounds(element) {
                    if width < 24. || height < 24. {
                        push(
                            issues,
                            "states/pending",
                            format!("dock action is {width}x{height}, smaller than 24x24"),
                            "give every action a 24x24 hit target (A11Y-03)",
                        );
                    }
                    right = right.max(x + width);
                }
            }
            _ => {}
        }
    }
    if buttons < 3 {
        push(
            issues,
            "states/pending",
            format!("found {buttons} dock actions; expected reject, allow, and source"),
            "re-capture the dock",
        );
    }
    if let Some((x, _, width, _)) = dock_bounds
        && (right - (x + width)).abs() > 1.
    {
        push(
            issues,
            "states/pending",
            format!(
                "dock actions end at {right}, dock edge is {}; the right spine drifted",
                x + width
            ),
            "let the action group end on the dock edge (LAY-02)",
        );
    }
}

fn check_min_window(run: &Path, slug: &str, issues: &mut Vec<Issue>) {
    let directory = run.join("min").join("pending");
    if !gate_meta(&directory, 1120., 760., None, "min/pending", issues) {
        return;
    }
    let elements = match load_elements(&directory.join("elements.json")) {
        Ok(elements) => elements,
        Err(error) => {
            push(
                issues,
                "min/pending",
                error,
                "re-run capture with --min-window",
            );
            return;
        }
    };
    gate_surface_fits(&elements, 1120., 760., slug, "min/pending", issues);
}

fn check_text_scale(run: &Path, percent: &str, scale: &str, slug: &str, issues: &mut Vec<Issue>) {
    let directory = run.join(format!("text-{percent}")).join("pending");
    let expected: f64 = scale.parse().expect("static scale");
    if !gate_meta(
        &directory,
        1440.,
        900.,
        Some(expected),
        &format!("text-{percent}/pending"),
        issues,
    ) {
        return;
    }
    let elements = match load_elements(&directory.join("elements.json")) {
        Ok(elements) => elements,
        Err(error) => {
            push(
                issues,
                &format!("text-{percent}/pending"),
                error,
                "re-run capture with --text-scale",
            );
            return;
        }
    };
    gate_surface_fits(
        &elements,
        1440.,
        900.,
        slug,
        &format!("text-{percent}/pending"),
        issues,
    );
    gate_no_overlap(&elements, slug, &format!("text-{percent}/pending"), issues);
}

fn gate_meta(
    directory: &Path,
    width: f64,
    height: f64,
    text_scale: Option<f64>,
    label: &str,
    issues: &mut Vec<Issue>,
) -> bool {
    let meta_path = directory.join("meta.json");
    if !meta_path.is_file() {
        push(
            issues,
            label,
            "missing capture",
            "capture the state at this size or text scale",
        );
        return false;
    }
    let meta = match read_json(&meta_path) {
        Ok(meta) => meta,
        Err(error) => {
            push(issues, label, error, "re-run capture");
            return false;
        }
    };
    if size(&meta) != Some((width, height)) {
        push(
            issues,
            label,
            format!("expected a {width}x{height} capture"),
            "capture at the size this gate names",
        );
    }
    if let Some(expected) = text_scale
        && !text_scale_of(&meta).is_some_and(|actual| (actual - expected).abs() < 0.001)
    {
        push(
            issues,
            label,
            "meta.json does not record the requested text scale",
            "re-run capture with --text-scale",
        );
    }
    if !directory.join("elements.json").is_file() {
        push(issues, label, "missing elements.json", "re-run capture");
        return false;
    }
    true
}

fn gate_surface_fits(
    elements: &[Value],
    width: f64,
    height: f64,
    slug: &str,
    label: &str,
    issues: &mut Vec<Issue>,
) {
    let Some(surface) = find_surface(elements, slug) else {
        push(
            issues,
            label,
            format!("the {slug} surface is missing from this capture"),
            "capture the pending state with the surface visible",
        );
        return;
    };
    if let Some((x, y, w, h)) = bounds(surface)
        && (x < 0. || y < 0. || x + w > width + 0.5 || y + h > height + 0.5)
    {
        push(
            issues,
            label,
            format!("the surface overflows the window: x={x} y={y} w={w} h={h}"),
            "keep the surface inside the window (LAY-03)",
        );
    }
    let root = last_path(surface).unwrap_or_default().to_owned();
    let mut buttons = 0usize;
    for element in elements {
        if !path_contains(element, &root) || role(element) != Some("Button") {
            continue;
        }
        buttons += 1;
        if !visible(element) {
            push(
                issues,
                label,
                "a surface action is not visible",
                "keep every action visible at this size",
            );
        }
        if let Some((x, y, w, h)) = bounds(element) {
            if w < 24. || h < 24. {
                push(
                    issues,
                    label,
                    format!("a surface action is {w}x{h}, smaller than 24x24"),
                    "give every action a 24x24 hit target (A11Y-03)",
                );
            }
            if x + w > width + 0.5 || y + h > height + 0.5 {
                push(
                    issues,
                    label,
                    "a surface action falls outside the window",
                    "keep every action reachable (LAY-03)",
                );
            }
        }
    }
    if buttons == 0 {
        push(
            issues,
            label,
            "the surface has no disclosure or action button",
            "keep the surface keyboard reachable (A11Y-02)",
        );
    }
    if slug == "approval-dock" {
        match find_named(elements, "approval-allow-") {
            Some(allow) => {
                if !visible(allow) {
                    push(
                        issues,
                        label,
                        "the allow action is not visible",
                        "keep the primary action visible",
                    );
                }
                if disabled(allow) == Some(true) {
                    push(
                        issues,
                        label,
                        "the allow action is disabled",
                        "capture an answerable pending state",
                    );
                }
                if let Some((x, y, w, h)) = bounds(allow)
                    && (x + w > width + 0.5 || y + h > height + 0.5)
                {
                    push(
                        issues,
                        label,
                        "the allow action falls outside the window",
                        "keep the primary action reachable (LAY-03)",
                    );
                }
            }
            None => push(issues, label, "the allow action is missing", "re-capture"),
        }
    }
}

fn gate_no_overlap(elements: &[Value], slug: &str, label: &str, issues: &mut Vec<Issue>) {
    let Some(dock) = find_surface(elements, slug) else {
        return;
    };
    let dock_id = last_path(dock).unwrap_or_default().to_owned();
    let rects: Vec<_> = elements
        .iter()
        .filter(|element| path_contains(element, &dock_id))
        .filter(|element| role(element) == Some("Label"))
        .filter_map(|element| bounds(element).map(|rect| (rect, element)))
        .collect();
    for (index, (left, left_element)) in rects.iter().enumerate() {
        for (right, right_element) in rects.iter().skip(index + 1) {
            if intersects(*left, *right) {
                push(
                    issues,
                    label,
                    format!(
                        "text overlaps between {:?} and {:?}",
                        last_path(left_element),
                        last_path(right_element)
                    ),
                    "let text wrap or grow instead of overlapping (A11Y-04)",
                );
            }
        }
    }
}

fn intersects(left: (f64, f64, f64, f64), right: (f64, f64, f64, f64)) -> bool {
    left.0 < right.0 + right.2
        && right.0 < left.0 + left.2
        && left.1 < right.1 + right.3
        && right.1 < left.1 + left.3
}

fn check_pick(run: &Path, issues: &mut Vec<Issue>) -> Option<Value> {
    let path = run.join("pick.json");
    if !path.is_file() {
        push(
            issues,
            "pick.json",
            "missing maintainer pick",
            "run design pick with the maintainer's verbatim words before capturing the final states",
        );
        return None;
    }
    let pick = match read_json(&path) {
        Ok(pick) => pick,
        Err(error) => {
            push(
                issues,
                "pick.json",
                error,
                "rewrite the pick with design pick",
            );
            return None;
        }
    };
    let chosen = pick
        .get("chosen")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if !matches!(chosen, "a" | "b" | "c") {
        push(
            issues,
            "pick.json",
            "chosen is not a, b, or c",
            "re-run design pick",
        );
    }
    let quote = pick
        .get("quote")
        .and_then(Value::as_array)
        .map_or_else(String::new, |lines| {
            lines
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join("\n")
        });
    if quote.trim().chars().count() < 8 {
        push(
            issues,
            "pick.json",
            "the maintainer quote is missing or too short",
            "record the maintainer's actual words",
        );
    }
    let distances = pick.get("distances").and_then(Value::as_object);
    let minimum = pick
        .get("min_distance")
        .and_then(number_value)
        .unwrap_or(16.);
    match distances {
        Some(distances) if distances.len() == 3 => {
            for (pair, value) in distances {
                let Some(distance) = number_value(value) else {
                    push(
                        issues,
                        "pick.json",
                        format!("distance {pair} is not a number"),
                        "re-run design pick",
                    );
                    continue;
                };
                if distance < minimum {
                    push(
                        issues,
                        "pick.json",
                        format!("directions {pair} differ by only {distance} bits"),
                        "the recorded pick used directions that were too similar",
                    );
                }
            }
        }
        _ => push(
            issues,
            "pick.json",
            "expected three pairwise direction distances",
            "re-run design pick --dry-run, then design pick",
        ),
    }
    Some(pick)
}

fn check_polish(run: &Path, required: bool, issues: &mut Vec<Issue>) {
    let path = run.join("polish-log.md");
    let Ok(text) = fs::read_to_string(&path) else {
        if required {
            push(
                issues,
                "polish-log.md",
                "missing",
                "write the three worst problems with their state and region before review",
            );
        } else {
            println!("note: polish-log.md is missing; write it before the isolated review");
        }
        return;
    };
    let bullets = text
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with("- ") || line.starts_with("* "))
        .filter(|line| line.chars().count() >= 8)
        .count();
    if bullets < 3 {
        push(
            issues,
            "polish-log.md",
            format!("found {bullets} concrete bullets; at least 3 are required"),
            "name three worst problems, each tied to a state and region",
        );
    }
}

fn check_before_after(run: &Path, pick: Option<&Value>, issues: &mut Vec<Issue>) {
    let Some(chosen) = pick
        .and_then(|pick| pick.get("chosen"))
        .and_then(Value::as_str)
    else {
        return;
    };
    let before = run
        .join("variants")
        .join(chosen)
        .join("pending")
        .join("shot.png");
    let after = run.join("states").join("pending").join("shot.png");
    if !before.is_file() {
        push(
            issues,
            &format!("variants/{chosen}/pending/shot.png"),
            "missing the pre-change capture",
            "the pick stage must keep the chosen direction's capture for the before/after pair (PROC-05)",
        );
        return;
    }
    match (hash::sha256_file(&before), hash::sha256_file(&after)) {
        (Ok(before), Ok(after)) if before == after => push(
            issues,
            "states/pending",
            "the before and after captures are identical",
            "the promoted change must produce a new capture (PROC-05)",
        ),
        (Ok(_), Ok(_)) => {}
        _ => push(
            issues,
            "states/pending",
            "cannot hash the before/after pair",
            "re-capture",
        ),
    }
}

#[allow(clippy::too_many_lines)]
fn check_review(run: &Path, required: bool, issues: &mut Vec<Issue>) {
    let path = run.join("review.json");
    if !path.is_file() {
        if required {
            push(
                issues,
                "review.json",
                "missing isolated review",
                "run design packet, hand it to a fresh reviewer, and write review.json",
            );
        } else {
            println!("note: review.json is missing; ready once the isolated review runs");
        }
        return;
    }
    let review = match read_json(&path) {
        Ok(review) => review,
        Err(error) => {
            push(
                issues,
                "review.json",
                error,
                "rewrite the review in the documented shape",
            );
            return;
        }
    };
    if review
        .get("reviewer")
        .and_then(Value::as_str)
        .is_none_or(|reviewer| reviewer.trim().is_empty())
    {
        push(
            issues,
            "review.json",
            "reviewer is empty",
            "name the isolated reviewer or session",
        );
    }
    let Some(dimensions) = review.get("dimensions").and_then(Value::as_object) else {
        push(
            issues,
            "review.json",
            "dimensions are missing",
            "score all six dimensions",
        );
        return;
    };
    for dimension in REVIEW_DIMENSIONS {
        let Some(entry) = dimensions
            .iter()
            .find_map(|(name, value)| (name == dimension).then_some(value))
        else {
            push(
                issues,
                "review.json",
                format!("missing dimension {dimension}"),
                "score all six dimensions",
            );
            continue;
        };
        if !entry
            .get("score")
            .and_then(number_value)
            .is_some_and(|score| (1.0..=5.0).contains(&score))
        {
            push(
                issues,
                "review.json",
                format!("{dimension} has no 1..5 score"),
                "score every dimension",
            );
        }
        if entry
            .get("notes")
            .and_then(Value::as_str)
            .is_none_or(|notes| notes.trim().is_empty())
        {
            push(
                issues,
                "review.json",
                format!("{dimension} has no notes"),
                "record what was seen, not only a number",
            );
        }
    }
    let findings = review
        .get("findings")
        .and_then(Value::as_array)
        .unwrap_or_default();
    if findings.len() < 2 {
        push(
            issues,
            "review.json",
            format!("found {} findings; at least 2 are required", findings.len()),
            "name concrete issues with state and region",
        );
    }
    for (index, finding) in findings.iter().enumerate() {
        for field in ["state", "region", "issue"] {
            if finding
                .get(field)
                .and_then(Value::as_str)
                .is_none_or(|value| value.trim().is_empty())
            {
                push(
                    issues,
                    "review.json",
                    format!("finding #{} has no {field}", index + 1),
                    "every finding names a state, region, and issue",
                );
            }
        }
    }
    if review
        .get("not_checked")
        .and_then(Value::as_array)
        .is_none()
    {
        push(
            issues,
            "review.json",
            "not_checked must be an array (it may be empty)",
            "state what the reviewer could not check",
        );
    }
}

pub(super) fn review_hash(run: &Path) -> Option<String> {
    let path = run.join("review.json");
    path.is_file()
        .then(|| hash::sha256_file(&path).ok())
        .flatten()
}

pub(super) fn pick_value(run: &Path) -> Result<Value, String> {
    read_json(&run.join("pick.json"))
}

fn load_elements(path: &Path) -> Result<Vec<Value>, String> {
    let text = fs::read_to_string(path).map_err(|err| format!("read {}: {err}", path.display()))?;
    let value = json::parse(&text).map_err(|err| format!("parse {}: {err}", path.display()))?;
    let elements = value
        .as_array()
        .ok_or_else(|| format!("{} is not an array", path.display()))?;
    if elements.is_empty() {
        return Err(format!("{} is empty", path.display()));
    }
    Ok(elements.to_vec())
}

fn read_json(path: &Path) -> Result<Value, String> {
    let text = fs::read_to_string(path).map_err(|err| format!("read {}: {err}", path.display()))?;
    json::parse(&text).map_err(|err| format!("parse {}: {err}", path.display()))
}

fn find_surface<'a>(elements: &'a [Value], slug: &str) -> Option<&'a Value> {
    let marker = format!("{slug}-");
    let mut best: Option<(&Value, f64)> = None;
    for element in elements {
        let Some(name) = last_path(element) else {
            continue;
        };
        if !name.contains(&marker) {
            continue;
        }
        let Some((_, _, width, height)) = bounds(element) else {
            continue;
        };
        let area = width * height;
        if best.is_none_or(|(_, current)| area > current) {
            best = Some((element, area));
        }
    }
    best.map(|(element, _)| element)
}

fn find_named<'a>(elements: &'a [Value], prefix: &str) -> Option<&'a Value> {
    elements
        .iter()
        .find(|element| last_path(element).is_some_and(|name| name.contains(prefix)))
}

fn last_path(element: &Value) -> Option<&str> {
    element
        .get("path")
        .and_then(Value::as_array)?
        .last()?
        .as_str()
}

fn path_contains(element: &Value, needle: &str) -> bool {
    element
        .get("path")
        .and_then(Value::as_array)
        .is_some_and(|path| {
            path.iter()
                .any(|part| part.as_str().is_some_and(|value| value.contains(needle)))
        })
}

fn role(element: &Value) -> Option<&str> {
    element.get("role").and_then(Value::as_str)
}

fn bounds(element: &Value) -> Option<(f64, f64, f64, f64)> {
    let bounds = element.get("bounds")?;
    Some((
        field_number(bounds, "x")?,
        field_number(bounds, "y")?,
        field_number(bounds, "width")?,
        field_number(bounds, "height")?,
    ))
}

fn disabled(element: &Value) -> Option<bool> {
    element.get("disabled").and_then(Value::as_bool)
}

fn visible(element: &Value) -> bool {
    element
        .get("visible")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn field_number(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(number_value)
}

fn number_value(value: &Value) -> Option<f64> {
    match value {
        Value::Number(text) => text.parse().ok(),
        _ => None,
    }
}

fn size(meta: &Value) -> Option<(f64, f64)> {
    let size = meta.get("size")?.as_array()?;
    Some((number_value(size.first()?)?, number_value(size.get(1)?)?))
}

fn text_scale(meta: &Value) -> Option<f64> {
    meta.get("text_scale").and_then(number_value)
}

fn text_scale_of(meta: &Value) -> Option<f64> {
    text_scale(meta)
}

fn push(issues: &mut Vec<Issue>, entry: &str, missing: impl Into<String>, fix: impl Into<String>) {
    issues.push((entry.to_owned(), missing.into(), fix.into()));
}

fn report(issues: &[Issue]) -> Result<(), String> {
    let mut report = format!("error: design check failed ({} issue(s))", issues.len());
    for (entry, missing, fix) in issues {
        write!(
            report,
            "\n\n  entry: {entry}\n  missing: {missing}\n  fix: {fix}"
        )
        .expect("write a design check issue");
    }
    Err(report)
}
