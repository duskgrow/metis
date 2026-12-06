//! Ordered application of durable Session windows and live event frames.

use serde_json::Value;

use crate::client::{ClientError, ClientResult};

/// Change produced by one durable Session frame.
#[derive(Clone, Debug, PartialEq)]
pub enum JournalUpdate {
    /// Replace the visible history window. Older pages may still be available.
    Replace(Vec<Value>),
    /// Append newly delivered live events. Duplicates produce an empty vector.
    Append(Vec<Value>),
}

impl JournalUpdate {
    #[must_use]
    pub fn into_events(self) -> Vec<Value> {
        match self {
            Self::Replace(events) | Self::Append(events) => events,
        }
    }
}

/// Tracks one Session's visible history window and durable live cursor.
///
/// Follow snapshots replace the window, including on reconnect. Callers use
/// `has_more` and `prepend_page` to load older history; live event sequences
/// advance independently. Assistant-stream frames are transient and never
/// advance the durable cursor.
#[derive(Clone, Debug)]
pub struct SessionJournal {
    session_id: String,
    cursor: Option<i64>,
    pagination_through_seq: Option<i64>,
    window_start: Option<i64>,
    has_more: bool,
}

impl SessionJournal {
    #[must_use]
    pub fn new(session_id: impl Into<String>) -> Self {
        Self {
            session_id: session_id.into(),
            cursor: None,
            pagination_through_seq: None,
            window_start: None,
            has_more: false,
        }
    }

    /// Last durable sequence applied, or `None` before the first snapshot.
    #[must_use]
    pub fn cursor(&self) -> Option<i64> {
        self.cursor
    }

    /// Inclusive `throughSeq` cutoff anchored by the most recent snapshot for
    /// `session/page` pagination, or `None` before the first snapshot.
    #[must_use]
    pub fn pagination_through_seq(&self) -> Option<i64> {
        self.pagination_through_seq
    }

    /// First sequence in the current visible window.
    #[must_use]
    pub fn window_start(&self) -> Option<i64> {
        self.window_start
    }

    /// Whether `session/page` can provide history older than this window.
    #[must_use]
    pub fn has_more(&self) -> bool {
        self.has_more
    }

    /// Parameters `(through_seq, before_seq)` for the next older `session/page`
    /// request, or `None` when no older history window is available.
    #[must_use]
    pub fn next_page_request(&self) -> Option<(i64, i64)> {
        if !self.has_more {
            return None;
        }
        let through_seq = self.pagination_through_seq?;
        let before_seq = self.window_start?;
        (before_seq > 0).then_some((through_seq, before_seq))
    }

    /// Apply one `session/follow` frame.
    pub fn apply(&mut self, frame: &Value) -> ClientResult<JournalUpdate> {
        match frame.get("type").and_then(Value::as_str) {
            Some("snapshot") => self.apply_snapshot(frame),
            Some("event") => self.apply_event(frame).map(JournalUpdate::Append),
            Some("assistant-stream") if self.cursor.is_some() => {
                Ok(JournalUpdate::Append(Vec::new()))
            }
            Some("assistant-stream") => Err(ClientError::Protocol(
                "assistant stream arrived before the initial snapshot",
            )),
            _ => Err(ClientError::Protocol("unknown Session journal frame")),
        }
    }

    /// Prepend one older `session/page` result to the current window.
    ///
    /// Live events may advance `cursor()` while an older page is in flight, so
    /// the page's returned cutoff (`page.cursor`, echoing `throughSeq`) is
    /// valid anywhere in `[pagination_through_seq, cursor]` as long as its
    /// records sit strictly below `window_start` and meet it contiguously.
    pub fn prepend_page(&mut self, page: &Value) -> ClientResult<Vec<Value>> {
        let Some(live_cursor) = self.cursor else {
            return Err(ClientError::Protocol(
                "Session page arrived without an older-history window",
            ));
        };
        if !self.has_more {
            return Err(ClientError::Protocol(
                "Session page arrived without an older-history window",
            ));
        }
        let parsed = parse_page(page)?;
        let min_through_seq = self.pagination_through_seq.unwrap_or(live_cursor);
        if parsed.cursor < min_through_seq || parsed.cursor > live_cursor {
            return Err(ClientError::Protocol(
                "Session page used a different history cutoff",
            ));
        }
        let meets_window = match parsed.events.last() {
            Some((seq, _)) => self.window_start == seq.checked_add(1),
            None => self.window_start == Some(0) && !parsed.has_more,
        };
        if !meets_window {
            return Err(ClientError::Protocol(
                "Session page does not meet the current window",
            ));
        }
        let new_window_start = parsed
            .events
            .first()
            .map(|(seq, _)| *seq)
            .or(self.window_start);
        if parsed.has_more && new_window_start.is_none_or(|start| start <= 0) {
            return Err(ClientError::Protocol(
                "Session page claimed more history past sequence 0",
            ));
        }
        self.window_start = new_window_start;
        self.has_more = parsed.has_more;
        Ok(parsed.events.into_iter().map(|(_, event)| event).collect())
    }

    fn apply_snapshot(&mut self, snapshot: &Value) -> ClientResult<JournalUpdate> {
        if snapshot.pointer("/header/id").and_then(Value::as_str) != Some(&self.session_id) {
            return Err(ClientError::Protocol("Session snapshot has the wrong id"));
        }
        let parsed = parse_page(snapshot)?;
        let valid_tail = match parsed.events.last() {
            Some((seq, _)) => *seq == parsed.cursor,
            None => parsed.cursor == -1,
        };
        if !valid_tail {
            return Err(ClientError::Protocol(
                "Session snapshot records do not meet its cursor",
            ));
        }
        if self.cursor.is_some_and(|cursor| parsed.cursor < cursor) {
            return Err(ClientError::Protocol(
                "Session snapshot moved the cursor back",
            ));
        }
        let window_start = parsed.events.first().map(|(seq, _)| *seq);
        if parsed.has_more && window_start.is_none_or(|start| start <= 0) {
            return Err(ClientError::Protocol(
                "Session snapshot claimed more history past sequence 0",
            ));
        }
        self.cursor = Some(parsed.cursor);
        self.pagination_through_seq = Some(parsed.cursor);
        self.window_start = window_start;
        self.has_more = parsed.has_more;
        Ok(JournalUpdate::Replace(
            parsed.events.into_iter().map(|(_, event)| event).collect(),
        ))
    }

    fn apply_event(&mut self, frame: &Value) -> ClientResult<Vec<Value>> {
        let cursor = self.cursor.ok_or(ClientError::Protocol(
            "Session event arrived before the initial snapshot",
        ))?;
        let event =
            frame
                .get("event")
                .filter(|event| event.is_object())
                .ok_or(ClientError::Protocol(
                    "Session event frame omitted its event",
                ))?;
        let seq = event_seq(event)?;
        if seq <= cursor {
            return Ok(Vec::new());
        }
        if Some(cursor) != seq.checked_sub(1) {
            return Err(ClientError::Protocol(
                "Session event stream skipped a sequence",
            ));
        }
        self.cursor = Some(seq);
        self.window_start.get_or_insert(seq);
        Ok(vec![event.clone()])
    }
}

struct ParsedPage {
    cursor: i64,
    events: Vec<(i64, Value)>,
    has_more: bool,
}

fn parse_page(page: &Value) -> ClientResult<ParsedPage> {
    let cursor = page
        .get("cursor")
        .and_then(Value::as_i64)
        .filter(|cursor| *cursor >= -1)
        .ok_or(ClientError::Protocol("Session page omitted its cursor"))?;
    let has_more = page
        .get("hasMore")
        .and_then(Value::as_bool)
        .ok_or(ClientError::Protocol("Session page omitted hasMore"))?;
    let records = page
        .get("records")
        .and_then(Value::as_array)
        .ok_or(ClientError::Protocol("Session page omitted records"))?;
    let mut events = Vec::with_capacity(records.len());
    for record in records {
        let event = event_from_record(record)?;
        let seq = event_seq(event)?;
        if let Some((previous, _)) = events.last()
            && Some(*previous) != seq.checked_sub(1)
        {
            return Err(ClientError::Protocol(
                "Session page records are not consecutive",
            ));
        }
        events.push((seq, event.clone()));
    }

    Ok(ParsedPage {
        cursor,
        events,
        has_more,
    })
}

fn event_from_record(record: &Value) -> ClientResult<&Value> {
    if record.get("type").and_then(Value::as_str) != Some("event") {
        return Err(ClientError::Protocol(
            "Session page contained a non-event record",
        ));
    }
    record
        .get("event")
        .filter(|event| event.is_object())
        .ok_or(ClientError::Protocol(
            "Session page record omitted its event",
        ))
}

fn event_seq(event: &Value) -> ClientResult<i64> {
    event
        .get("seq")
        .and_then(Value::as_i64)
        .filter(|seq| *seq >= 0)
        .ok_or(ClientError::Protocol(
            "Session event omitted a valid sequence",
        ))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn page(cursor: i64, seqs: &[i64], has_more: bool) -> Value {
        json!({
            "cursor": cursor,
            "hasMore": has_more,
            "records": seqs.iter().map(|seq| json!({
                "type": "event",
                "event": { "type": "session/title", "seq": seq },
            })).collect::<Vec<_>>(),
        })
    }

    fn snapshot(cursor: i64, seqs: &[i64], has_more: bool) -> Value {
        let mut value = page(cursor, seqs, has_more);
        value["type"] = json!("snapshot");
        value["header"] = json!({ "id": "session-1" });
        value
    }

    fn event(seq: i64) -> Value {
        json!({
            "type": "event",
            "event": { "type": "session/title", "seq": seq },
        })
    }

    fn seqs(events: &[Value]) -> Vec<i64> {
        events
            .iter()
            .map(|event| event["seq"].as_i64().unwrap())
            .collect()
    }

    #[test]
    fn snapshot_and_live_events_form_a_deduplicated_sequence() {
        let mut journal = SessionJournal::new("session-1");
        let update = journal.apply(&snapshot(1, &[0, 1], false)).unwrap();
        assert_eq!(seqs(&update.into_events()), [0, 1]);
        assert_eq!(journal.cursor(), Some(1));
        assert_eq!(
            journal.apply(&event(1)).unwrap().into_events(),
            Vec::<Value>::new()
        );
        assert_eq!(seqs(&journal.apply(&event(2)).unwrap().into_events()), [2]);
        assert_eq!(
            journal
                .apply(&json!({ "type": "assistant-stream", "frame": {} }))
                .unwrap()
                .into_events(),
            Vec::<Value>::new()
        );
        assert_eq!(journal.cursor(), Some(2));
    }

    #[test]
    fn paginated_reconnect_replaces_the_window_and_prepends_older_pages() {
        let mut journal = SessionJournal::new("session-1");
        journal.apply(&snapshot(1, &[0, 1], false)).unwrap();
        let update = journal.apply(&snapshot(4, &[3, 4], true)).unwrap();
        assert!(matches!(update, JournalUpdate::Replace(_)));
        assert_eq!(seqs(&update.into_events()), [3, 4]);
        assert_eq!(journal.window_start(), Some(3));
        assert!(journal.has_more());
        let older = journal.prepend_page(&page(4, &[0, 1, 2], false)).unwrap();
        assert_eq!(seqs(&older), [0, 1, 2]);
        assert_eq!(journal.window_start(), Some(0));
        assert!(!journal.has_more());
        assert_eq!(seqs(&journal.apply(&event(5)).unwrap().into_events()), [5]);
    }

    #[test]
    fn gaps_and_backwards_snapshots_do_not_change_the_cursor() {
        let mut journal = SessionJournal::new("session-1");
        journal.apply(&snapshot(1, &[0, 1], false)).unwrap();
        assert_eq!(
            journal.apply(&event(3)),
            Err(ClientError::Protocol(
                "Session event stream skipped a sequence"
            ))
        );
        assert_eq!(journal.cursor(), Some(1));
        assert_eq!(
            journal.apply(&snapshot(0, &[0], false)),
            Err(ClientError::Protocol(
                "Session snapshot moved the cursor back"
            ))
        );
        assert_eq!(journal.cursor(), Some(1));
    }

    #[test]
    fn malformed_windows_and_unmatched_pages_are_rejected() {
        let mut journal = SessionJournal::new("session-1");
        let mut wrong = snapshot(0, &[0], false);
        wrong["header"]["id"] = json!("session-2");
        assert_eq!(
            journal.apply(&wrong),
            Err(ClientError::Protocol("Session snapshot has the wrong id"))
        );
        assert_eq!(
            journal.apply(&snapshot(3, &[0, 2], false)),
            Err(ClientError::Protocol(
                "Session page records are not consecutive"
            ))
        );
        assert_eq!(
            journal.apply(&snapshot(3, &[2], false)),
            Err(ClientError::Protocol(
                "Session snapshot records do not meet its cursor"
            ))
        );
        assert_eq!(journal.cursor(), None);

        journal.apply(&snapshot(4, &[3, 4], true)).unwrap();
        assert_eq!(
            journal.prepend_page(&page(4, &[0, 1], true)),
            Err(ClientError::Protocol(
                "Session page does not meet the current window"
            ))
        );
        assert_eq!(journal.window_start(), Some(3));
        assert!(journal.has_more());
        assert_eq!(
            journal.prepend_page(&page(3, &[2], true)),
            Err(ClientError::Protocol(
                "Session page used a different history cutoff"
            ))
        );
    }

    #[test]
    fn empty_history_has_a_consistent_cursor_and_window() {
        let mut journal = SessionJournal::new("session-1");
        assert_eq!(
            journal.apply(&snapshot(-1, &[], false)).unwrap(),
            JournalUpdate::Replace(Vec::new())
        );
        assert_eq!(journal.cursor(), Some(-1));
        assert_eq!(journal.pagination_through_seq(), Some(-1));
        assert_eq!(journal.window_start(), None);
        assert!(!journal.has_more());
        assert_eq!(journal.next_page_request(), None);
    }

    #[test]
    fn prepend_page_succeeds_after_live_events_advance_cursor() {
        let mut journal = SessionJournal::new("session-1");
        journal.apply(&snapshot(5, &[4, 5], true)).unwrap();
        assert_eq!(journal.pagination_through_seq(), Some(5));
        assert_eq!(journal.next_page_request(), Some((5, 4)));

        // Live events advance `cursor()` past the snapshot cutoff while the
        // older page request uses either the snapshot cutoff or current cursor.
        assert_eq!(seqs(&journal.apply(&event(6)).unwrap().into_events()), [6]);
        assert_eq!(seqs(&journal.apply(&event(7)).unwrap().into_events()), [7]);
        assert_eq!(journal.cursor(), Some(7));
        assert_eq!(journal.pagination_through_seq(), Some(5));
        assert_eq!(journal.next_page_request(), Some((5, 4)));

        let first_older = journal.prepend_page(&page(5, &[2, 3], true)).unwrap();
        assert_eq!(seqs(&first_older), [2, 3]);
        assert_eq!(journal.cursor(), Some(7));
        assert_eq!(journal.window_start(), Some(2));
        assert!(journal.has_more());
        assert_eq!(journal.next_page_request(), Some((5, 2)));

        // A page requested at the current live cursor is also valid.
        let second_older = journal.prepend_page(&page(7, &[0, 1], false)).unwrap();
        assert_eq!(seqs(&second_older), [0, 1]);
        assert_eq!(journal.cursor(), Some(7));
        assert_eq!(journal.window_start(), Some(0));
        assert!(!journal.has_more());
        assert_eq!(journal.next_page_request(), None);
    }

    #[test]
    fn prepend_page_rejects_out_of_range_cutoffs_duplicates_and_bad_order() {
        let mut journal = SessionJournal::new("session-1");
        journal.apply(&snapshot(5, &[4, 5], true)).unwrap();
        journal.apply(&event(6)).unwrap();

        // Future cursor beyond the live cursor is rejected.
        assert_eq!(
            journal.prepend_page(&page(7, &[2, 3], true)),
            Err(ClientError::Protocol(
                "Session page used a different history cutoff"
            ))
        );
        // Cutoff older than the snapshot anchor is rejected.
        assert_eq!(
            journal.prepend_page(&page(4, &[2, 3], true)),
            Err(ClientError::Protocol(
                "Session page used a different history cutoff"
            ))
        );
        // Overlapping record duplicating `window_start` is rejected.
        assert_eq!(
            journal.prepend_page(&page(5, &[3, 4], true)),
            Err(ClientError::Protocol(
                "Session page does not meet the current window"
            ))
        );
        // Non-monotonic / out-of-order records are rejected.
        assert_eq!(
            journal.prepend_page(&page(5, &[3, 2], true)),
            Err(ClientError::Protocol(
                "Session page records are not consecutive"
            ))
        );
        // `hasMore: true` at seq 0 is rejected.
        assert_eq!(
            journal.prepend_page(&page(5, &[0, 1, 2, 3], true)),
            Err(ClientError::Protocol(
                "Session page claimed more history past sequence 0"
            ))
        );
        // Failed prepends leave journal state untouched.
        assert_eq!(journal.cursor(), Some(6));
        assert_eq!(journal.window_start(), Some(4));
        assert!(journal.has_more());
    }

    #[test]
    fn reconnect_snapshot_resets_pagination_anchor_and_window() {
        let mut journal = SessionJournal::new("session-1");
        journal.apply(&snapshot(5, &[4, 5], true)).unwrap();
        journal.prepend_page(&page(5, &[2, 3], true)).unwrap();
        assert_eq!(journal.window_start(), Some(2));
        assert!(journal.has_more());

        // Reconnect returns a newer tail snapshot; older-page anchor resets.
        journal.apply(&snapshot(8, &[6, 7, 8], true)).unwrap();
        assert_eq!(journal.cursor(), Some(8));
        assert_eq!(journal.pagination_through_seq(), Some(8));
        assert_eq!(journal.window_start(), Some(6));
        assert!(journal.has_more());
        assert_eq!(journal.next_page_request(), Some((8, 6)));

        // Stale page anchored at the old snapshot cutoff (5) is rejected.
        assert_eq!(
            journal.prepend_page(&page(5, &[4, 5], true)),
            Err(ClientError::Protocol(
                "Session page used a different history cutoff"
            ))
        );

        // Fresh page anchored at the new snapshot cutoff succeeds.
        let older = journal.prepend_page(&page(8, &[3, 4, 5], true)).unwrap();
        assert_eq!(seqs(&older), [3, 4, 5]);
        assert_eq!(journal.window_start(), Some(3));
        assert!(journal.has_more());

        // Reconnect with full history clears `has_more`.
        journal
            .apply(&snapshot(9, &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], false))
            .unwrap();
        assert_eq!(journal.window_start(), Some(0));
        assert!(!journal.has_more());
        assert_eq!(journal.next_page_request(), None);
    }
}
