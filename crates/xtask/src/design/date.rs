//! ISO dates for allowlist expiry without a calendar dependency.
//!
//! Allowlists carry `expires = "YYYY-MM-DD"`. The date is compared as a string
//! after validation; the current date comes from the system clock so a stale
//! exception fails even when the command is run outside CI.

use std::time::{SystemTime, UNIX_EPOCH};

pub fn today_iso() -> String {
    let days = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_secs() / 86_400);
    format_days(i64::try_from(days).unwrap_or(i64::MAX))
}

pub fn format_days(days: i64) -> String {
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}")
}

/// Days since 1970-01-01 for a validated ISO date; used by the metrics
/// baseline to measure promotion intervals.
pub fn day_number(date: &str) -> Option<i64> {
    validate_iso(date).ok()?;
    let (year, month, day) = parse_iso(date)?;
    Some(days_from_civil(year, month, day))
}

pub fn validate_iso(date: &str) -> Result<(), String> {
    let Some((year, month, day)) = parse_iso(date) else {
        return Err(format!("invalid ISO date {date:?}; expected YYYY-MM-DD"));
    };
    if year < 1970 || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return Err(format!("invalid ISO date {date:?}"));
    }
    let round_trip = format_days(days_from_civil(year, month, day));
    if round_trip != date {
        return Err(format!("invalid ISO date {date:?}"));
    }
    Ok(())
}

fn parse_iso(date: &str) -> Option<(i32, u32, u32)> {
    let mut parts = date.split('-');
    let year = parts.next()?.parse().ok()?;
    let month = parts.next()?.parse().ok()?;
    let day = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((year, month, day))
}

/// Howard Hinnant's civil-from-days algorithm (days since 1970-01-01).
fn civil_from_days(days: i64) -> (i32, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { year + 1 } else { year };
    (
        i32::try_from(year).unwrap_or(i32::MAX),
        u32::try_from(month).unwrap_or(1),
        u32::try_from(day).unwrap_or(1),
    )
}

fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let year = i64::from(year) - i64::from(month <= 2);
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let month = i64::from(month);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_dates_round_trip() {
        assert_eq!(format_days(0), "1970-01-01");
        assert_eq!(format_days(20_000), "2024-10-04");
        assert!(validate_iso("2026-11-29").is_ok());
        assert!(validate_iso("2026-02-30").is_err());
        assert!(validate_iso("2026-13-01").is_err());
        assert!(validate_iso("29-11-2026").is_err());
    }

    #[test]
    fn days_from_civil_matches_epoch() {
        assert_eq!(days_from_civil(1970, 1, 1), 0);
        assert_eq!(days_from_civil(2026, 11, 29), 20_786);
        assert_eq!(day_number("2026-11-29"), Some(20_786));
        assert_eq!(day_number("29-11-2026"), None);
    }
}
