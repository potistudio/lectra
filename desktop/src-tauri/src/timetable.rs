//! Timetable import ("コマあわせ" JSON export) and time-based lecture resolution.
//!
//! Only scheduling fields (terms, periods, courses, slots, cancellations, moves) are kept when
//! importing; account info, online passwords, memos, friends and groups are discarded so no
//! personal data or secret-like strings ever enter `app_settings`.

use crate::settings;
use crate::storage::LocalStore;
use chrono::{Datelike, Local, NaiveDate, NaiveDateTime, NaiveTime};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};

pub const TIMETABLE_SETTING_KEY: &str = "timetable";
/// Default lead time (minutes) before class start for matching the upcoming lecture.
pub const DEFAULT_LEAD_MINUTES: i64 = 15;

// ------------------------------------------------------------------ stored normalized model

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TimetableData {
    pub source_app: Option<String>,
    pub tables: Vec<NormalizedTimetable>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct NormalizedTimetable {
    pub year: Option<i32>,
    pub name: String,
    pub archived: bool,
    pub terms: Vec<TimetableTerm>,
    pub periods: Vec<TimetablePeriod>,
    pub courses: Vec<TimetableCourse>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TimetableTerm {
    pub name: String,
    pub start: String, // YYYY-MM-DD
    pub end: String,   // YYYY-MM-DD
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TimetablePeriod {
    pub number: u32,
    pub start: String, // HH:MM
    pub end: String,   // HH:MM
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TimetableSlot {
    /// 1 = Monday .. 7 = Sunday
    pub weekday: u32,
    pub period: u32,
    pub span: u32,
    /// `"every"` | `"odd"` | `"even"`
    pub week: String,
    pub room: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TimetableMove {
    pub from: String, // YYYY-MM-DD
    pub to: String,   // YYYY-MM-DD
    pub period: u32,
    pub span: u32,
    pub room: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TimetableCourse {
    pub title: String,
    pub terms: Vec<String>,
    pub slots: Vec<TimetableSlot>,
    pub cancelled_dates: Vec<String>,
    pub moves: Vec<TimetableMove>,
    pub is_online: bool,
    #[serde(default)]
    pub online_url: Option<String>,
}

// ------------------------------------------------------------------ resolution outputs (UI + Rust)

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TimetableMatch {
    /// Stable per-occurrence identifier (`YYYY-MM-DD:period:title`) for auto-record deduplication.
    pub occurrence_key: String,
    pub course_title: String,
    pub session_number: u32,
    pub suggested_title: String,
    pub term_name: String,
    pub period_start: u32,
    pub period_end: u32,
    pub start_time: String,
    pub end_time: String,
    pub room: Option<String>,
    pub is_online: bool,
    #[serde(default)]
    pub online_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TimetableOnlineCourse {
    pub title: String,
    pub terms: Vec<String>,
    pub online_url: String,
    /// Compact schedule label (e.g. `"木4"`, `"火2–3"`).
    pub schedule_label: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct TimetableSummary {
    pub loaded: bool,
    pub source_app: Option<String>,
    pub timetable_name: Option<String>,
    pub year: Option<i32>,
    pub course_count: usize,
    pub active_term: Option<String>,
    pub current_match: Option<TimetableMatch>,
    pub next_match: Option<TimetableMatch>,
    #[serde(default)]
    pub online_courses: Vec<TimetableOnlineCourse>,
}

// ------------------------------------------------------------------ raw Komaawase JSON parser

#[derive(Deserialize)]
struct RawExport {
    app: Option<String>,
    timetables: Option<Vec<RawTimetable>>,
    // Also tolerate a bare single-timetable JSON object.
    year: Option<i32>,
    name: Option<String>,
    archived: Option<bool>,
    terms: Option<Vec<RawTerm>>,
    periods: Option<Vec<RawPeriod>>,
    courses: Option<Vec<RawCourse>>,
}

#[derive(Deserialize)]
struct RawTimetable {
    year: Option<i32>,
    name: Option<String>,
    #[serde(default)]
    archived: bool,
    #[serde(default)]
    terms: Vec<RawTerm>,
    #[serde(default)]
    periods: Vec<RawPeriod>,
    #[serde(default)]
    courses: Vec<RawCourse>,
}

#[derive(Deserialize)]
struct RawTerm {
    name: String,
    start: String,
    end: String,
}

#[derive(Deserialize)]
struct RawPeriod {
    number: u32,
    start: String,
    end: String,
}

#[derive(Deserialize)]
struct RawCourse {
    title: String,
    #[serde(default)]
    terms: Vec<String>,
    #[serde(default)]
    slots: Vec<RawSlot>,
    #[serde(default)]
    notes: Vec<RawNote>,
    #[serde(default)]
    moves: Vec<RawMove>,
    #[serde(rename = "onlineUrl")]
    online_url: Option<String>,
}

#[derive(Deserialize)]
struct RawSlot {
    weekday: u32,
    period: u32,
    #[serde(default = "default_span")]
    span: u32,
    #[serde(default = "default_week")]
    week: String,
    room: Option<String>,
}

#[derive(Deserialize)]
struct RawNote {
    kind: Option<String>,
    date: Option<String>,
}

#[derive(Deserialize)]
struct RawMove {
    from: String,
    to: String,
    period: u32,
    #[serde(default = "default_span")]
    span: u32,
    room: Option<String>,
}

fn default_span() -> u32 {
    1
}

fn default_week() -> String {
    "every".into()
}

/// Validate and normalize an online class URL (Zoom / web meeting link).
/// Only `http://`, `https://`, and `zoommtg://` URLs without whitespace, control characters,
/// or embedded credentials are accepted.
pub fn sanitize_online_url(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return None;
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("zoommtg://"))
    {
        return None;
    }
    // Reject embedded userinfo (`scheme://user:pass@host`) or strings flagged as secrets.
    if let Some(after_scheme) = trimmed.split_once("://").map(|(_, rest)| rest) {
        let authority = after_scheme.split(['/', '?', '#']).next().unwrap_or("");
        if authority.is_empty() || authority.contains('@') {
            return None;
        }
    }
    if settings::looks_like_secret(trimmed) {
        return None;
    }
    Some(trimmed.to_owned())
}

/// Open a validated online class URL using the OS default handler (browser / Zoom client).
pub fn open_online_url(url: &str, locale: &str) -> Result<(), String> {
    let en = locale == "en";
    let clean = sanitize_online_url(Some(url)).ok_or_else(|| {
        if en {
            "Not a valid online class URL (https:// / http:// / zoommtg://)".to_string()
        } else {
            "有効なオンライン授業 URL（https:// / http:// / zoommtg://）ではありません".to_string()
        }
    })?;
    #[cfg(windows)]
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

        let verb: Vec<u16> = OsStr::new("open").encode_wide().chain(Some(0)).collect();
        let target: Vec<u16> = OsStr::new(&clean).encode_wide().chain(Some(0)).collect();
        // SAFETY: `verb` and `target` are NUL-terminated UTF-16 strings that outlive the call;
        // ShellExecuteW bypasses cmd.exe so query strings with `&` are preserved intact.
        let rc = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                target.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        } as isize;
        if rc <= 32 {
            return Err(if en {
                format!("Could not open URL (ShellExecuteW error {rc})")
            } else {
                format!("URL を開けませんでした (ShellExecuteW error {rc})")
            });
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        // Absolute path (GUI apps get a minimal PATH). `open` returns at once and exits non-zero
        // when no app handles the URL (e.g. `zoommtg://` without Zoom), so callers can fall back.
        let status = std::process::Command::new("/usr/bin/open")
            .arg(&clean)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err(if en {
                format!("Could not open URL (/usr/bin/open exited with {status})")
            } else {
                format!("URL を開けませんでした (/usr/bin/open exited with {status})")
            });
        }
        Ok(())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        // `xdg-open` may stay alive while the handler starts: spawn it and reap it in the
        // background (no zombie process, no blocked caller).
        let mut child = std::process::Command::new(crate::model_manager::system_tool("xdg-open"))
            .arg(&clean)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
}

fn normalize_table(raw: RawTimetable) -> Result<NormalizedTimetable, String> {
    let mut terms = Vec::new();
    for term in raw.terms {
        if parse_date(&term.start).is_none() || parse_date(&term.end).is_none() {
            return Err(format!(
                "Invalid term date range for '{}': {} .. {}",
                term.name, term.start, term.end
            ));
        }
        terms.push(TimetableTerm {
            name: term.name.trim().to_owned(),
            start: term.start.trim().to_owned(),
            end: term.end.trim().to_owned(),
        });
    }

    let mut periods = Vec::new();
    for p in raw.periods {
        if parse_time(&p.start).is_none() || parse_time(&p.end).is_none() {
            return Err(format!(
                "Invalid period time for period {}: {} .. {}",
                p.number, p.start, p.end
            ));
        }
        periods.push(TimetablePeriod {
            number: p.number,
            start: p.start.trim().to_owned(),
            end: p.end.trim().to_owned(),
        });
    }
    if periods.is_empty() {
        return Err("Timetable JSON must contain at least one period definition".into());
    }

    let mut courses = Vec::new();
    for c in raw.courses {
        let title = c.title.trim().to_owned();
        if title.is_empty() {
            continue;
        }
        let cancelled_dates: Vec<String> = c
            .notes
            .into_iter()
            .filter(|n| n.kind.as_deref() == Some("cancel"))
            .filter_map(|n| n.date)
            .filter(|d| parse_date(d).is_some())
            .collect();
        let moves: Vec<TimetableMove> = c
            .moves
            .into_iter()
            .filter(|m| parse_date(&m.from).is_some() && parse_date(&m.to).is_some())
            .map(|m| TimetableMove {
                from: m.from,
                to: m.to,
                period: m.period,
                span: m.span.max(1),
                room: m.room.filter(|r| !r.trim().is_empty()),
            })
            .collect();
        let slots: Vec<TimetableSlot> = c
            .slots
            .into_iter()
            .filter(|s| (1..=7).contains(&s.weekday) && s.period > 0)
            .map(|s| TimetableSlot {
                weekday: s.weekday,
                period: s.period,
                span: s.span.max(1),
                week: if matches!(s.week.as_str(), "odd" | "even") {
                    s.week
                } else {
                    "every".into()
                },
                room: s.room.filter(|r| !r.trim().is_empty()),
            })
            .collect();
        let room_online = slots.iter().any(|s| {
            s.room
                .as_deref()
                .is_some_and(|r| r.contains("オンライン") || r.to_ascii_lowercase().contains("online"))
        });
        let online_url = sanitize_online_url(c.online_url.as_deref());
        let has_online_url = online_url.is_some();
        courses.push(TimetableCourse {
            title,
            terms: c.terms.into_iter().map(|t| t.trim().to_owned()).collect(),
            slots,
            cancelled_dates,
            moves,
            is_online: room_online || has_online_url,
            online_url,
        });
    }

    let name = raw
        .name
        .filter(|n| !n.trim().is_empty())
        .unwrap_or_else(|| {
            raw.year
                .map(|y| format!("{y}年度"))
                .unwrap_or_else(|| "Timetable".into())
        });

    Ok(NormalizedTimetable {
        year: raw.year,
        name,
        archived: raw.archived,
        terms,
        periods,
        courses,
    })
}

/// Parse a "コマあわせ" export JSON (or a standalone timetable JSON) into normalized data.
pub fn parse_timetable_json(json_str: &str) -> Result<TimetableData, String> {
    let raw: RawExport =
        serde_json::from_str(json_str).map_err(|e| format!("Invalid timetable JSON: {e}"))?;
    let raw_tables = if let Some(tables) = raw.timetables {
        tables
    } else if raw.periods.is_some() && raw.courses.is_some() {
        vec![RawTimetable {
            year: raw.year,
            name: raw.name,
            archived: raw.archived.unwrap_or(false),
            terms: raw.terms.unwrap_or_default(),
            periods: raw.periods.unwrap_or_default(),
            courses: raw.courses.unwrap_or_default(),
        }]
    } else {
        return Err("JSON does not contain a 'timetables' array".into());
    };
    if raw_tables.is_empty() {
        return Err("No timetables found in JSON".into());
    }
    let mut tables = Vec::with_capacity(raw_tables.len());
    for t in raw_tables {
        tables.push(normalize_table(t)?);
    }
    Ok(TimetableData {
        source_app: raw.app,
        tables,
    })
}

// ------------------------------------------------------------------ persistence

pub fn save_timetable(store: &LocalStore, data: &TimetableData) -> Result<(), String> {
    let val = serde_json::to_value(data).map_err(|e| e.to_string())?;
    settings::set_setting(store, TIMETABLE_SETTING_KEY, &val).map_err(|e| e.to_string())
}

pub fn load_timetable(store: &LocalStore) -> Result<Option<TimetableData>, String> {
    let Some(val) = settings::get_setting(store, TIMETABLE_SETTING_KEY).map_err(|e| e.to_string())?
    else {
        return Ok(None);
    };
    if val.is_null() {
        return Ok(None);
    }
    serde_json::from_value(val)
        .map(Some)
        .map_err(|e| format!("Failed to read stored timetable: {e}"))
}

pub fn clear_timetable(store: &LocalStore) -> Result<(), String> {
    settings::set_setting(store, TIMETABLE_SETTING_KEY, &serde_json::Value::Null)
        .map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ occurrence & matching logic

fn parse_date(s: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d").ok()
}

fn parse_time(s: &str) -> Option<NaiveTime> {
    NaiveTime::parse_from_str(s.trim(), "%H:%M").ok()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Occurrence {
    date: NaiveDate,
    period: u32,
    span: u32,
    room: Option<String>,
}

/// Enumerate every scheduled session of `course` inside `term`, sorted chronologically,
/// applying cancellations (`cancelled_dates`) and reschedules (`moves`).
fn course_occurrences(course: &TimetableCourse, term: &TimetableTerm) -> Vec<Occurrence> {
    let (Some(start), Some(end)) = (parse_date(&term.start), parse_date(&term.end)) else {
        return Vec::new();
    };
    if end < start {
        return Vec::new();
    }

    let cancelled: HashSet<NaiveDate> = course
        .cancelled_dates
        .iter()
        .filter_map(|d| parse_date(d))
        .collect();
    let moved_from: HashSet<NaiveDate> = course
        .moves
        .iter()
        .filter_map(|m| parse_date(&m.from))
        .collect();

    let mut by_key: BTreeMap<(NaiveDate, u32), Occurrence> = BTreeMap::new();
    let mut day = start;
    while day <= end {
        if !cancelled.contains(&day) && !moved_from.contains(&day) {
            let weekday = day.weekday().number_from_monday();
            let week_index = ((day - start).num_days() / 7) + 1; // 1-indexed
            for slot in &course.slots {
                if slot.weekday != weekday {
                    continue;
                }
                let week_ok = match slot.week.as_str() {
                    "odd" => week_index % 2 == 1,
                    "even" => week_index % 2 == 0,
                    _ => true,
                };
                if !week_ok {
                    continue;
                }
                by_key.entry((day, slot.period)).or_insert_with(|| Occurrence {
                    date: day,
                    period: slot.period,
                    span: slot.span.max(1),
                    room: slot.room.clone(),
                });
            }
        }
        let Some(next) = day.succ_opt() else { break };
        day = next;
    }

    for mv in &course.moves {
        let Some(to_date) = parse_date(&mv.to) else {
            continue;
        };
        // Only apply moves belonging to this term's window (either `from` or `to` falls in term).
        let from_in_term = parse_date(&mv.from).is_some_and(|d| d >= start && d <= end);
        let to_in_term = to_date >= start && to_date <= end;
        if !from_in_term && !to_in_term {
            continue;
        }
        by_key.insert(
            (to_date, mv.period),
            Occurrence {
                date: to_date,
                period: mv.period,
                span: mv.span.max(1),
                room: mv.room.clone(),
            },
        );
    }

    by_key.into_values().collect()
}

fn select_table<'a>(data: &'a TimetableData, today: NaiveDate) -> Option<&'a NormalizedTimetable> {
    // Prefer an unarchived table that has a term covering `today`.
    let active_matching = data.tables.iter().find(|t| {
        !t.archived
            && t.terms.iter().any(|term| {
                parse_date(&term.start).is_some_and(|s| today >= s)
                    && parse_date(&term.end).is_some_and(|e| today <= e)
            })
    });
    active_matching
        .or_else(|| data.tables.iter().find(|t| !t.archived))
        .or_else(|| data.tables.first())
}

fn active_terms_for<'a>(table: &'a NormalizedTimetable, today: NaiveDate) -> Vec<&'a TimetableTerm> {
    table
        .terms
        .iter()
        .filter(|term| {
            parse_date(&term.start).is_some_and(|s| today >= s)
                && parse_date(&term.end).is_some_and(|e| today <= e)
        })
        .collect()
}

fn period_bounds(periods: &[TimetablePeriod], start_num: u32, span: u32) -> Option<(NaiveTime, NaiveTime, String, String)> {
    let end_num = start_num + span.saturating_sub(1);
    let p_start = periods.iter().find(|p| p.number == start_num)?;
    let p_end = periods.iter().find(|p| p.number == end_num).unwrap_or(p_start);
    let t_start = parse_time(&p_start.start)?;
    let t_end = parse_time(&p_end.end)?;
    Some((t_start, t_end, p_start.start.clone(), p_end.end.clone()))
}

fn weekday_short_ja(weekday: u32) -> &'static str {
    match weekday {
        1 => "月",
        2 => "火",
        3 => "水",
        4 => "木",
        5 => "金",
        6 => "土",
        7 => "日",
        _ => "",
    }
}

fn format_schedule_label(slots: &[TimetableSlot]) -> String {
    let mut parts = Vec::new();
    for slot in slots {
        let wd = weekday_short_ja(slot.weekday);
        let end = slot.period + slot.span.saturating_sub(1);
        let label = if slot.span > 1 {
            format!("{wd}{}–{}", slot.period, end)
        } else {
            format!("{wd}{}", slot.period)
        };
        if !parts.contains(&label) {
            parts.push(label);
        }
    }
    parts.join("・")
}

/// Collect unique courses with an online URL from `table`, prioritizing courses in `active_terms`.
fn collect_online_courses(
    table: &NormalizedTimetable,
    active_terms: &[String],
) -> Vec<TimetableOnlineCourse> {
    let mut seen = HashSet::new();
    let mut active = Vec::new();
    let mut other = Vec::new();
    for course in &table.courses {
        let Some(url) = course.online_url.as_ref() else {
            continue;
        };
        if !seen.insert(course.title.clone()) {
            continue;
        }
        let item = TimetableOnlineCourse {
            title: course.title.clone(),
            terms: course.terms.clone(),
            online_url: url.clone(),
            schedule_label: format_schedule_label(&course.slots),
        };
        let in_active_term = active_terms.is_empty()
            || course.terms.is_empty()
            || course.terms.iter().any(|t| active_terms.contains(t));
        if in_active_term {
            active.push(item);
        } else {
            other.push(item);
        }
    }
    active.extend(other);
    active
}

impl TimetableData {
    /// Resolve the lecture happening at `now` (including `lead_minutes` before class start).
    pub fn resolve_at(&self, now: NaiveDateTime, lead_minutes: i64) -> Option<TimetableMatch> {
        let (current, _) = self.resolve_current_and_next(now, lead_minutes);
        current
    }

    /// Resolve both the current lecture (with `lead_minutes` lead time) and the next lecture today.
    pub fn resolve_current_and_next(
        &self,
        now: NaiveDateTime,
        lead_minutes: i64,
    ) -> (Option<TimetableMatch>, Option<TimetableMatch>) {
        let today = now.date();
        let now_time = now.time();
        let Some(table) = select_table(self, today) else {
            return (None, None);
        };
        let terms = active_terms_for(table, today);
        if terms.is_empty() {
            return (None, None);
        }

        let mut current: Option<(NaiveTime, TimetableMatch)> = None;
        let mut next: Option<(NaiveTime, TimetableMatch)> = None;

        for term in &terms {
            for course in &table.courses {
                if !course.terms.is_empty() && !course.terms.iter().any(|t| t == &term.name) {
                    continue;
                }
                let occurrences = course_occurrences(course, term);
                for (idx, occ) in occurrences.iter().enumerate() {
                    if occ.date != today {
                        continue;
                    }
                    let Some((t_start, t_end, start_str, end_str)) =
                        period_bounds(&table.periods, occ.period, occ.span)
                    else {
                        continue;
                    };
                    let lead = chrono::Duration::minutes(lead_minutes.max(0));
                    let window_start = t_start
                        .overflowing_sub_signed(lead)
                        .0;
                    // Guard against midnight wrap-around when lead > t_start.
                    let in_window = if t_start >= window_start {
                        now_time >= window_start && now_time <= t_end
                    } else {
                        now_time <= t_end
                    };

                    let session_number = (idx + 1) as u32;
                    let m = TimetableMatch {
                        occurrence_key: format!("{}:{}:{}", occ.date, occ.period, course.title),
                        course_title: course.title.clone(),
                        session_number,
                        suggested_title: format!("{} #{}", course.title, session_number),
                        term_name: term.name.clone(),
                        period_start: occ.period,
                        period_end: occ.period + occ.span.saturating_sub(1),
                        start_time: start_str,
                        end_time: end_str,
                        room: occ.room.clone(),
                        is_online: course.is_online,
                        online_url: course.online_url.clone(),
                    };

                    if in_window {
                        // If two classes overlap the lead window, prefer the one whose start is closer to `now`.
                        let replace = match &current {
                            None => true,
                            Some((prev_start, _)) => {
                                (t_start - now_time).num_seconds().abs()
                                    < (*prev_start - now_time).num_seconds().abs()
                            }
                        };
                        if replace {
                            current = Some((t_start, m));
                        }
                    } else if t_start > now_time {
                        let replace = match &next {
                            None => true,
                            Some((prev_start, _)) => t_start < *prev_start,
                        };
                        if replace {
                            next = Some((t_start, m));
                        }
                    }
                }
            }
        }

        (current.map(|(_, m)| m), next.map(|(_, m)| m))
    }

    pub fn summary_at(&self, now: NaiveDateTime, lead_minutes: i64) -> TimetableSummary {
        let today = now.date();
        let table = select_table(self, today);
        let active_terms: Vec<String> = table
            .map(|t| active_terms_for(t, today).into_iter().map(|term| term.name.clone()).collect())
            .unwrap_or_default();
        let active_term = active_terms.first().cloned();
        let online_courses = table
            .map(|t| collect_online_courses(t, &active_terms))
            .unwrap_or_default();
        let (current_match, next_match) = self.resolve_current_and_next(now, lead_minutes);
        TimetableSummary {
            loaded: true,
            source_app: self.source_app.clone(),
            timetable_name: table.map(|t| t.name.clone()),
            year: table.and_then(|t| t.year),
            course_count: table.map(|t| t.courses.len()).unwrap_or(0),
            active_term,
            current_match,
            next_match,
            online_courses,
        }
    }

    pub fn summary_now(&self) -> TimetableSummary {
        self.summary_at(Local::now().naive_local(), DEFAULT_LEAD_MINUTES)
    }

    pub fn resolve_now(&self, lead_minutes: i64) -> Option<TimetableMatch> {
        self.resolve_at(Local::now().naive_local(), lead_minutes)
    }

    /// Check whether `url` matches an online URL present in the imported timetable.
    pub fn contains_online_url(&self, url: &str) -> bool {
        let Some(clean) = sanitize_online_url(Some(url)) else {
            return false;
        };
        self.tables
            .iter()
            .flat_map(|t| t.courses.iter())
            .any(|c| c.online_url.as_deref() == Some(clean.as_str()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_KOMAAWASE: &str = r#"{
      "app": "コマあわせ",
      "format": 1,
      "account": { "email": "user@example.com", "nickname": "test" },
      "timetables": [
        {
          "year": 2026,
          "name": "2026年度",
          "archived": false,
          "terms": [
            { "name": "Q4", "group": "後期", "start": "2026-11-30", "end": "2027-02-08" }
          ],
          "periods": [
            { "number": 1, "start": "08:40", "end": "10:10" },
            { "number": 2, "start": "10:20", "end": "11:50" },
            { "number": 3, "start": "12:40", "end": "14:10" },
            { "number": 4, "start": "14:20", "end": "15:50" }
          ],
          "courses": [
            {
              "title": "法律の起源と現代社会に生きる法律",
              "onlineUrl": "https://example.zoom.us/j/123",
              "onlinePassword": "secret_password_should_be_dropped",
              "terms": ["Q4"],
              "slots": [{ "weekday": 4, "period": 4, "span": 1, "week": "every", "room": "オンライン" }],
              "notes": [],
              "moves": []
            },
            {
              "title": "広告制作B",
              "terms": ["Q4"],
              "slots": [{ "weekday": 2, "period": 2, "span": 1, "week": "every", "room": "オンライン" }],
              "notes": [{ "kind": "cancel", "date": "2027-01-05", "body": "" }],
              "moves": [{ "from": "2027-01-05", "to": "2027-02-02", "period": 2, "span": 1, "room": "オンライン" }]
            },
            {
              "title": "Core Eng IV Com-A (G1)",
              "terms": ["Q4"],
              "slots": [
                { "weekday": 2, "period": 1, "span": 1, "week": "every", "room": "E13" },
                { "weekday": 4, "period": 2, "span": 1, "week": "every", "room": "E13" }
              ],
              "notes": [{ "kind": "cancel", "date": "2026-12-24", "body": "" }],
              "moves": [{ "from": "2026-12-24", "to": "2027-02-02", "period": 1, "span": 1, "room": "E13" }]
            }
          ]
        }
      ]
    }"#;

    fn dt(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()
    }

    #[test]
    fn resolves_lecture_and_session_number_with_lead_time() {
        let data = parse_timetable_json(SAMPLE_KOMAAWASE).unwrap();
        // 2026-12-17 is the 3rd Thursday in Q4 (12/03, 12/10, 12/17).
        // 14:15 is 5 minutes before 4th period (14:20-15:50).
        let m = data.resolve_at(dt("2026-12-17 14:15"), 15).unwrap();
        assert_eq!(m.course_title, "法律の起源と現代社会に生きる法律");
        assert_eq!(m.session_number, 3);
        assert_eq!(m.suggested_title, "法律の起源と現代社会に生きる法律 #3");
        assert!(m.is_online);
        assert_eq!(m.online_url.as_deref(), Some("https://example.zoom.us/j/123"));
        assert!(data.contains_online_url("https://example.zoom.us/j/123"));
        assert!(!data.contains_online_url("https://evil.example/phish"));

        // With 0-minute lead time, 14:15 is before start, 14:20 is inside.
        assert!(data.resolve_at(dt("2026-12-17 14:15"), 0).is_none());
        assert_eq!(
            data.resolve_at(dt("2026-12-17 14:20"), 0).unwrap().suggested_title,
            "法律の起源と現代社会に生きる法律 #3"
        );
    }

    #[test]
    fn handles_cancellations_moves_and_twice_weekly_courses() {
        let data = parse_timetable_json(SAMPLE_KOMAAWASE).unwrap();
        // 広告制作B: Tuesdays 12/1(#1), 12/8(#2), 12/15(#3)
        let ad = data.resolve_at(dt("2026-12-15 10:25"), 15).unwrap();
        assert_eq!(ad.suggested_title, "広告制作B #3");
        // Cancelled on 2027-01-05
        assert!(data.resolve_at(dt("2027-01-05 10:25"), 15).is_none());
        // Rescheduled to 2027-02-02
        let moved = data.resolve_at(dt("2027-02-02 10:25"), 15).unwrap();
        assert_eq!(moved.course_title, "広告制作B");

        // Core Eng IV meets Tue & Thu: 12/1(#1), 12/3(#2), 12/8(#3), 12/10(#4), 12/15(#5), 12/17(#6)
        let eng = data.resolve_at(dt("2026-12-17 10:30"), 15).unwrap();
        assert_eq!(eng.suggested_title, "Core Eng IV Com-A (G1) #6");
        // Cancelled on 2026-12-24
        assert!(data.resolve_at(dt("2026-12-24 10:30"), 15).is_none());
    }

    #[test]
    fn persists_to_local_store_without_triggering_secret_guard() {
        let dir = tempfile::tempdir().unwrap();
        let store = LocalStore::open(dir.path()).unwrap();
        let data = parse_timetable_json(SAMPLE_KOMAAWASE).unwrap();
        save_timetable(&store, &data).unwrap();
        let loaded = load_timetable(&store).unwrap().unwrap();
        assert_eq!(loaded, data);
        clear_timetable(&store).unwrap();
        assert!(load_timetable(&store).unwrap().is_none());
    }

    #[test]
    fn sanitize_online_url_rejects_unsafe_schemes_and_credentials() {
        assert_eq!(
            sanitize_online_url(Some(" https://us02web.zoom.us/j/12345?pwd=abc ")),
            Some("https://us02web.zoom.us/j/12345?pwd=abc".into())
        );
        assert_eq!(
            sanitize_online_url(Some("zoommtg://zoom.us/join?confno=12345")),
            Some("zoommtg://zoom.us/join?confno=12345".into())
        );
        assert_eq!(sanitize_online_url(Some("javascript:alert(1)")), None);
        assert_eq!(sanitize_online_url(Some("file:///C:/Windows/cmd.exe")), None);
        assert_eq!(sanitize_online_url(Some("https://user:pass@zoom.us/j/1")), None);
        assert_eq!(sanitize_online_url(Some("https://zoom.us/j/1?password=secret")), None);
        assert_eq!(sanitize_online_url(Some("https://zoom.us/j/1 && calc")), None);
    }

    #[test]
    fn summary_lists_online_courses_with_schedule_labels() {
        let data = parse_timetable_json(SAMPLE_KOMAAWASE).unwrap();
        let summary = data.summary_at(dt("2026-12-17 10:00"), 15);
        assert_eq!(summary.online_courses.len(), 1);
        assert_eq!(
            summary.online_courses[0].title,
            "法律の起源と現代社会に生きる法律"
        );
        assert_eq!(summary.online_courses[0].schedule_label, "木4");
        assert_eq!(
            summary.online_courses[0].online_url,
            "https://example.zoom.us/j/123"
        );
    }
}
