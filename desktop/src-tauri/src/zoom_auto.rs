//! Automatic Zoom recording driven by meeting-window detection (`AppSettings::zoom_auto_start`,
//! off by default; SPEC-01 §3.1–3.2).
//!
//! [`ZoomAutoRecorder::step`] is a pure decision function, polled every few seconds:
//! - a meeting window appears while the recorder is idle → start a Zoom-audio recording;
//! - the meeting window disappears → finalize immediately if grace is zero, otherwise wait for
//!   reconnection with capture paused; return before the deadline to continue the same session;
//! - recordings the user started or stopped by hand are never touched: stopping an automatic
//!   recording while still in the meeting suppresses auto start until that meeting ends;
//! - a failed start is not retried until the meeting ends (no error loop);
//! - a meeting that stays open after the timetable class ended does not record on forever: after
//!   `CLASS_END_SILENCE` the recording is finalized, and the next class starts a new one as soon
//!   as the meeting is audible again.
//!
//! Zoom merely running (home/lobby windows) never counts as a meeting (see `zoom_window`).

use crate::audio_capture::CaptureHandle;
use crate::commands::AppState;
use chrono::NaiveDateTime;
use crate::models::RecordingState;
use serde::Serialize;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const POLL: Duration = Duration::from_secs(3);
/// Silence after the class has ended that finalizes an automatic recording.
const CLASS_END_SILENCE: Duration = Duration::from_secs(5 * 60);
/// Event the UI listens to (refresh state, show a notice or the error).
pub const EVENT: &str = "zoom-auto-record";

#[derive(Debug, Clone, Serialize)]
pub struct AutoEvent {
    /// `started` | `waiting_for_reconnect` | `reconnected` | `resumed` | `stopped` | `class_ended` |
    /// `joined` | `error`
    pub kind: &'static str,
    /// `"zoom"` | `"timetable"` | `"keep_awake"`
    pub source: &'static str,
    pub session_id: Option<String>,
    pub message: Option<String>,
}

/// Poll Zoom meeting windows and timetable schedule, driving automatic recordings and URL joins.
/// Publishes detection changes even when automatic actions are disabled.
pub fn run_loop(app: AppHandle) {
    let mut auto = ZoomAutoRecorder::default();
    let mut timetable_auto = TimetableAutoRecorder::default();
    let mut timetable_joiner = TimetableAutoJoiner::default();
    let mut previous = None;
    let mut keep_awake = crate::keep_awake::KeepAwake::default();
    // Listens (without saving) for the next class after a class-end stop.
    let mut listener: Option<CaptureHandle> = None;
    let epoch = Instant::now();
    loop {
        std::thread::sleep(POLL);
        let state = app.state::<AppState>();
        let Ok(settings) = state.get_app_settings() else { continue };
        if let Err(e) = keep_awake.set(settings.keep_awake) {
            let message = Some(crate::messages::keep_awake(&settings.language, &e));
            let _ = app.emit(EVENT, AutoEvent { kind: "error", source: "keep_awake", session_id: None, message });
        }
        let detection = crate::zoom_window::detect_zoom_meeting(&[]);
        if previous.as_ref() != Some(&detection) {
            let _ = app.emit("zoom-detection-updated", &detection);
            previous = Some(detection.clone());
        }
        let in_meeting = detection.in_meeting;
        let (can_start, meeting_open) = (detection.can_start, detection.meeting_open);

        // Schedule-driven automatic Zoom/online class URL join (off by default).
        if settings.timetable_auto_join {
            let lead = settings.timetable_auto_join_lead_minutes.clamp(0, 30);
            let join_match = state.current_timetable_match(lead).ok().flatten();
            let join_allowed = join_match.as_ref().is_some_and(|m| {
                m.online_url.is_some()
                    && is_course_auto_join_enabled(
                        &m.course_title,
                        &settings.timetable_auto_join_excluded_courses,
                    )
            });
            if timetable_joiner.should_join(
                true,
                join_match.as_ref().map(|m| m.occurrence_key.as_str()),
                join_allowed,
                in_meeting,
            ) {
                if let Some(m) = join_match {
                    if let Some(url) = m.online_url.as_deref() {
                        timetable_joiner.mark_attempted(&m.occurrence_key);
                        let prefs = crate::zoom_join::ZoomJoinPrefs::from_settings(&settings);
                        let locale = settings.language.as_str();
                        let event = match crate::zoom_join::join_online_class(url, prefs, locale) {
                            Ok(()) => AutoEvent {
                                kind: "joined",
                                source: "timetable",
                                session_id: None,
                                message: Some(m.suggested_title),
                            },
                            Err(e) => AutoEvent {
                                kind: "error",
                                source: "timetable",
                                session_id: None,
                                message: Some(e),
                            },
                        };
                        let _ = app.emit(EVENT, event);
                    }
                }
            }
        } else {
            timetable_joiner.should_join(false, None, false, false);
        }

        let rec_state = state.recording_state();
        let active = state.active_session_id();
        // The class of an automatic recording, or the one a stopped recording is waiting for.
        let class = state
            .current_timetable_match(crate::timetable::DEFAULT_LEAD_MINUTES)
            .ok()
            .flatten()
            .and_then(|m| ClassRef::today(&m));
        if auto.is_standby() && rec_state == RecordingState::Idle {
            if listener.is_none() {
                let locale = settings.language.as_str();
                let opened = crate::commands::zoom_capture_source(locale)
                    .and_then(|source| CaptureHandle::start_localized(source, std::sync::Arc::new(|_| Ok(())), locale));
                match opened {
                    Ok(handle) => listener = Some(handle),
                    Err(e) => {
                        auto.start_failed();
                        let _ = app.emit(EVENT, AutoEvent { kind: "error", source: "zoom", session_id: None, message: Some(e) });
                    }
                }
            }
        } else {
            listener = None;
        }
        let quiet = state.capture_silent_for().is_some_and(|d| d >= CLASS_END_SILENCE);
        let action = auto.step(AutoInput {
            class: class.as_ref(),
            now: chrono::Local::now().naive_local(),
            quiet,
            heard: listener.as_ref().is_some_and(|l| l.heard_within(POLL * 2)),
            enabled: settings.zoom_auto_start,
            auto_stop: settings.zoom_auto_stop,
            can_start,
            meeting_open,
            state: &rec_state,
            active_session_id: active.as_deref(),
            now_ms: epoch.elapsed().as_millis() as i64,
            grace_ms: settings.reconnect_grace_ms,
        });
        let zoom_event = match action {
            AutoAction::None => None,
            AutoAction::Start => {
                listener = None;
                let mut status = detection;
                if let Some(title) = status.suggested_title.as_deref() {
                    let Ok(courses) = state.list_courses() else { continue };
                    if let Some((id, name)) = crate::zoom_window::match_course_for_title(title, &courses) {
                        status.matched_course_id = Some(id);
                        status.matched_course_name = Some(name);
                    }
                }
                let tt_match = state
                    .current_timetable_match(crate::timetable::DEFAULT_LEAD_MINUTES)
                    .ok()
                    .flatten();
                let (title, course_id) = if let Some(m) = tt_match {
                    let cid = state
                        .find_or_create_course_by_name(&m.course_title)
                        .ok()
                        .or(status.matched_course_id.clone());
                    (m.suggested_title, cid)
                } else {
                    let title = status
                        .suggested_title
                        .filter(|t| settings.zoom_auto_fill_title && !crate::zoom_window::is_generic_meeting_title(t))
                        .unwrap_or_else(|| {
                            let prefix = crate::messages::zoom_meeting(&settings.language);
                            format!("{} {}", prefix, chrono::Local::now().format("%Y-%m-%d %H:%M"))
                        });
                    (title, status.matched_course_id.clone())
                };
                let locale = settings.language.as_str();
                let started = crate::commands::zoom_capture_source(locale).and_then(|source| {
                    state.start_recording(&title, course_id, vec![], Some(source))
                });
                Some(match started {
                    Ok(session) => {
                        auto.started(session.session_id.clone());
                        AutoEvent { kind: "started", source: "zoom", session_id: Some(session.session_id), message: Some(title) }
                    }
                    Err(e) => {
                        auto.start_failed();
                        AutoEvent { kind: "error", source: "zoom", session_id: None, message: Some(e) }
                    }
                })
            }
            AutoAction::WaitForReconnect { pause } => {
                let result = if pause { state.pause_recording().map(|_| ()) } else { Ok(()) };
                Some(outcome(result, "waiting_for_reconnect", active.clone()))
            }
            AutoAction::Reconnected { resume } => {
                let result = if resume { state.resume_recording().map(|_| ()) } else { Ok(()) };
                Some(outcome(result, if resume { "resumed" } else { "reconnected" }, active.clone()))
            }
            action @ (AutoAction::Stop | AutoAction::ClassEnded) => {
                let kind = if action == AutoAction::Stop { "stopped" } else { "class_ended" };
                if let Some(session_id) = active.clone() {
                    let stopped = if action == AutoAction::ClassEnded {
                        state.stop_recording_if_running(&session_id)
                    } else {
                        state.stop_recording_for(&session_id)
                    };
                    let result = match stopped {
                        Ok(false) => {
                            // Paused by the user just now, or already saved / replaced by a manual one.
                            if action == AutoAction::ClassEnded && state.active_session_id().as_deref() == Some(session_id.as_str()) {
                                auto.class_end_declined(session_id.clone());
                            }
                            None
                        }
                        Ok(true) => Some(Ok(())),
                        Err(error) => Some(Err(error)),
                    };
                    if let Some(result) = result {
                        // Saved by the automatic stop (after the reconnect grace, if any): process it.
                        crate::auto_process::spawn(app.clone(), session_id.clone());
                        Some(outcome(result, kind, Some(session_id)))
                    } else {
                        None
                    }
                } else {
                    None
                }
            }
        };
        if let Some(event) = zoom_event {
            let _ = app.emit(EVENT, event);
            continue;
        }

        // Schedule-driven automatic recording from the imported timetable (off by default).
        let tt_now = if settings.timetable_auto_start {
            // Lead 0 min so recording begins right at class start and stops at class end.
            state.current_timetable_match(0).ok().flatten()
        } else {
            None
        };
        let rec_state = state.recording_state();
        let active = state.active_session_id();
        let tt_action = timetable_auto.step(TimetableInput {
            enabled: settings.timetable_auto_start,
            occurrence_key: tt_now.as_ref().map(|m| m.occurrence_key.as_str()),
            state: &rec_state,
            active_session_id: active.as_deref(),
        });
        let tt_event = match tt_action {
            TimetableAction::None => None,
            TimetableAction::Start => {
                let Some(m) = tt_now else { continue };
                let course_id = state.find_or_create_course_by_name(&m.course_title).ok();
                // Online class: record Zoom's own audio (Windows / macOS 14.2+ / Linux) when
                // Zoom is running; otherwise fall back to the microphone.
                let source = if m.is_online {
                    crate::commands::zoom_capture_source(settings.language.as_str())
                        .unwrap_or(crate::audio_capture::CaptureSource::DefaultInput)
                } else {
                    crate::audio_capture::CaptureSource::DefaultInput
                };
                Some(match state.start_recording(&m.suggested_title, course_id, vec![], Some(source)) {
                    Ok(session) => {
                        timetable_auto.started(session.session_id.clone(), m.occurrence_key);
                        AutoEvent {
                            kind: "started",
                            source: "timetable",
                            session_id: Some(session.session_id),
                            message: Some(m.suggested_title),
                        }
                    }
                    Err(e) => {
                        timetable_auto.start_failed(m.occurrence_key);
                        AutoEvent { kind: "error", source: "timetable", session_id: None, message: Some(e) }
                    }
                })
            }
            TimetableAction::Stop => {
                let Some(session_id) = active else { continue };
                match state.stop_recording_for(&session_id) {
                    Ok(false) => None,
                    Ok(true) => {
                        crate::auto_process::spawn(app.clone(), session_id.clone());
                        Some(AutoEvent { kind: "stopped", source: "timetable", session_id: Some(session_id), message: None })
                    }
                    Err(error) => {
                        crate::auto_process::spawn(app.clone(), session_id.clone());
                        Some(AutoEvent {
                            kind: "error",
                            source: "timetable",
                            session_id: Some(session_id),
                            message: Some(error),
                        })
                    }
                }
            }
        };
        if let Some(event) = tt_event {
            let _ = app.emit(EVENT, event);
        }
    }
}

fn is_course_auto_join_enabled(course_title: &str, excluded: &[String]) -> bool {
    !excluded.iter().any(|item| item == course_title)
}

fn outcome(result: Result<(), String>, kind: &'static str, session_id: Option<String>) -> AutoEvent {
    match result {
        Ok(()) => AutoEvent { kind, source: "zoom", session_id, message: None },
        Err(e) => AutoEvent { kind: "error", source: "zoom", session_id, message: Some(e) },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoAction {
    None,
    Start,
    WaitForReconnect { pause: bool },
    Reconnected { resume: bool },
    Stop,
    /// The class is over and nothing is being said, though the meeting is still open: finalize,
    /// then wait in the same meeting for the next class.
    ClassEnded,
}

/// A timetable class occurrence, as far as ending a recording needs it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClassRef {
    pub key: String,
    pub ends_at: NaiveDateTime,
}

impl ClassRef {
    fn today(m: &crate::timetable::TimetableMatch) -> Option<Self> {
        let end = chrono::NaiveTime::parse_from_str(&m.end_time, "%H:%M").ok()?;
        Some(Self { key: m.occurrence_key.clone(), ends_at: chrono::Local::now().date_naive().and_time(end) })
    }
}

#[derive(Debug, Clone, Copy)]
pub struct AutoInput<'a> {
    /// The class in session now (or about to start).
    pub class: Option<&'a ClassRef>,
    pub now: NaiveDateTime,
    /// The recording has heard nothing for `CLASS_END_SILENCE`.
    pub quiet: bool,
    /// While standing by: the meeting is audible again.
    pub heard: bool,
    pub enabled: bool,
    pub auto_stop: bool,
    /// A meeting window is on screen: a new recording may start.
    pub can_start: bool,
    /// The meeting still exists, on screen or not: an ongoing recording continues.
    pub meeting_open: bool,
    pub state: &'a RecordingState,
    pub active_session_id: Option<&'a str>,
    pub now_ms: i64,
    pub grace_ms: i64,
}

#[derive(Debug, Default)]
pub struct ZoomAutoRecorder {
    /// Session this module started and still owns.
    auto_session: Option<String>,
    /// When the meeting window went away (only while owning a session).
    missing_since_ms: Option<i64>,
    /// The pause was ours (so a returning meeting may resume it; a user pause is respected).
    paused_by_auto: bool,
    /// No auto start until the current meeting ends (user stopped it, or start failed).
    suppressed: bool,
    /// The class the owned recording belongs to.
    class: Option<ClassRef>,
    /// Stopped at the end of this class while the meeting stayed open.
    finished: Option<ClassRef>,
    /// The class at the moment `Start` was asked for; it may be over by the next poll.
    starting: Option<ClassRef>,
}

impl ZoomAutoRecorder {
    pub fn step(&mut self, i: AutoInput<'_>) -> AutoAction {
        let action = self.decide(i);
        if action == AutoAction::Start {
            self.starting = i.class.cloned();
        }
        action
    }

    fn decide(&mut self, i: AutoInput<'_>) -> AutoAction {
        // The user stopped (or replaced) our recording: let go, and stay out of this meeting.
        if let Some(own) = &self.auto_session {
            if i.active_session_id != Some(own.as_str()) {
                self.release();
                if i.meeting_open {
                    self.suppressed = true;
                }
            }
        }
        if !i.meeting_open && self.auto_session.is_none() {
            self.suppressed = false;
            self.finished = None;
        }
        if !i.enabled || !i.auto_stop {
            self.finished = None;
        }
        if !i.enabled {
            return AutoAction::None;
        }
        if !i.auto_stop {
            // Auto-stop disabled: never pause or finalize when the meeting window closes.
            self.missing_since_ms = None;
            self.paused_by_auto = false;
            return match (self.auto_session.is_some(), i.can_start) {
                (false, true) if *i.state == RecordingState::Idle && !self.suppressed => AutoAction::Start,
                _ => AutoAction::None,
            };
        }
        if self.auto_session.is_some()
            && (self.missing_since_ms.is_some_and(|since| i.now_ms - since >= i.grace_ms)
                || (!i.meeting_open && i.grace_ms == 0))
        {
            self.release();
            return AutoAction::Stop;
        }
        if self.auto_session.is_some() {
            if self.class.is_none() {
                self.class = i.class.cloned();
            }
            let over = self.class.as_ref().is_some_and(|c| i.now > c.ends_at);
            if over && i.quiet && i.meeting_open && *i.state == RecordingState::Recording {
                self.finished = self.class.take();
                self.release();
                return AutoAction::ClassEnded;
            }
        } else if let Some(done) = &self.finished {
            let next = i.class.is_some_and(|c| c.key != done.key);
            return if next && i.heard && !self.suppressed && *i.state == RecordingState::Idle {
                AutoAction::Start
            } else {
                AutoAction::None
            };
        }
        let present = if self.auto_session.is_some() { i.meeting_open } else { i.can_start };
        match (self.auto_session.is_some(), present) {
            (false, true) => {
                if *i.state == RecordingState::Idle && !self.suppressed {
                    AutoAction::Start
                } else {
                    AutoAction::None
                }
            }
            (true, true) => {
                if self.missing_since_ms.take().is_some() {
                    let resume = std::mem::take(&mut self.paused_by_auto)
                        && *i.state == RecordingState::Paused;
                    AutoAction::Reconnected { resume }
                } else {
                    AutoAction::None
                }
            }
            (true, false) => match self.missing_since_ms {
                None => {
                    self.missing_since_ms = Some(i.now_ms);
                    self.paused_by_auto = *i.state == RecordingState::Recording;
                    AutoAction::WaitForReconnect { pause: self.paused_by_auto }
                }
                Some(_) => AutoAction::None,
            },
            (false, false) => AutoAction::None,
        }
    }

    /// The caller started the recording that `Start` asked for.
    pub fn started(&mut self, session_id: String) {
        self.auto_session = Some(session_id);
        self.class = self.starting.take();
        self.finished = None;
        self.missing_since_ms = None;
        self.paused_by_auto = false;
    }

    /// Starting failed (e.g. Zoom audio unavailable): do not retry during this meeting.
    pub fn start_failed(&mut self) {
        self.suppressed = true;
        self.finished = None;
    }

    /// The recording `ClassEnded` asked to stop was paused by the user in the meantime: keep it.
    pub fn class_end_declined(&mut self, session_id: String) {
        self.auto_session = Some(session_id);
        self.class = self.finished.take();
    }

    /// Waiting in a meeting for the class after the one just recorded.
    pub fn is_standby(&self) -> bool {
        self.finished.is_some()
    }

    fn release(&mut self) {
        self.auto_session = None;
        self.missing_since_ms = None;
        self.paused_by_auto = false;
        self.class = None;
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimetableAction {
    None,
    Start,
    Stop,
}

#[derive(Debug, Clone, Copy)]
pub struct TimetableInput<'a> {
    pub enabled: bool,
    pub occurrence_key: Option<&'a str>,
    pub state: &'a RecordingState,
    pub active_session_id: Option<&'a str>,
}

/// Pure state machine for timetable-driven automatic recording.
#[derive(Debug, Default)]
pub struct TimetableAutoRecorder {
    auto_session: Option<String>,
    active_key: Option<String>,
    suppressed_key: Option<String>,
}

impl TimetableAutoRecorder {
    pub fn step(&mut self, i: TimetableInput<'_>) -> TimetableAction {
        if let Some(own) = &self.auto_session {
            if i.active_session_id != Some(own.as_str()) {
                // User stopped or replaced our recording: suppress re-starting this occurrence.
                self.suppressed_key = self.active_key.take();
                self.auto_session = None;
            }
        }
        if self.suppressed_key.as_deref() != i.occurrence_key {
            if i.occurrence_key.is_none() || self.auto_session.is_none() {
                self.suppressed_key = None;
            }
        }
        if !i.enabled {
            return TimetableAction::None;
        }
        if self.auto_session.is_some() {
            if self.active_key.as_deref() != i.occurrence_key {
                self.auto_session = None;
                self.active_key = None;
                return TimetableAction::Stop;
            }
            return TimetableAction::None;
        }
        if let Some(key) = i.occurrence_key {
            if *i.state == RecordingState::Idle && self.suppressed_key.as_deref() != Some(key) {
                return TimetableAction::Start;
            }
        }
        TimetableAction::None
    }

    pub fn started(&mut self, session_id: String, occurrence_key: String) {
        self.auto_session = Some(session_id);
        self.active_key = Some(occurrence_key);
    }

    pub fn start_failed(&mut self, occurrence_key: String) {
        self.suppressed_key = Some(occurrence_key);
    }
}

/// Pure deduplication state machine for timetable-driven automatic online URL joining.
/// Opens each scheduled occurrence's URL at most once and skips if the user is already in a meeting.
#[derive(Debug, Default)]
pub struct TimetableAutoJoiner {
    attempted_keys: std::collections::HashSet<String>,
}

impl TimetableAutoJoiner {
    pub fn should_join(
        &mut self,
        enabled: bool,
        occurrence_key: Option<&str>,
        has_online_url: bool,
        in_meeting: bool,
    ) -> bool {
        if !enabled {
            return false;
        }
        let Some(key) = occurrence_key else {
            return false;
        };
        if !has_online_url || in_meeting {
            return false;
        }
        !self.attempted_keys.contains(key)
    }

    pub fn mark_attempted(&mut self, occurrence_key: &str) {
        // Bound memory across long-running sessions by clearing stale keys once large.
        if self.attempted_keys.len() > 256 {
            self.attempted_keys.clear();
        }
        self.attempted_keys.insert(occurrence_key.to_owned());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Sim {
        auto: ZoomAutoRecorder,
        state: RecordingState,
        session: Option<String>,
        next_id: u32,
        grace_ms: i64,
        auto_stop: bool,
    }

    impl Sim {
        fn new() -> Self {
            Self { auto: ZoomAutoRecorder::default(), state: RecordingState::Idle, session: None, next_id: 0, grace_ms: 30_000, auto_stop: true }
        }

        /// One poll; applies the action like the app would and returns it.
        fn tick(&mut self, enabled: bool, in_meeting: bool, now_ms: i64) -> AutoAction {
            let action = self.auto.step(AutoInput {
                class: None,
                now: NaiveDateTime::default(),
                quiet: false,
                heard: false,
                enabled,
                auto_stop: self.auto_stop,
                can_start: in_meeting,
                meeting_open: in_meeting,
                state: &self.state,
                active_session_id: self.session.as_deref(),
                now_ms,
                grace_ms: self.grace_ms,
            });
            match action {
                AutoAction::Start => {
                    self.next_id += 1;
                    let id = format!("s{}", self.next_id);
                    self.session = Some(id.clone());
                    self.state = RecordingState::Recording;
                    self.auto.started(id);
                }
                AutoAction::WaitForReconnect { pause: true } => self.state = RecordingState::Paused,
                AutoAction::Reconnected { resume: true } => self.state = RecordingState::Recording,
                AutoAction::Stop => {
                    self.state = RecordingState::Idle;
                    self.session = None;
                }
                _ => {}
            }
            action
        }

        fn user_stop(&mut self) {
            self.state = RecordingState::Idle;
            self.session = None;
        }
    }

    #[test]
    fn disabled_never_starts() {
        let mut s = Sim::new();
        assert_eq!(s.tick(false, true, 0), AutoAction::None);
        assert_eq!(s.state, RecordingState::Idle);
    }

    #[test]
    fn starts_once_per_meeting_and_ignores_duplicates() {
        let mut s = Sim::new();
        assert_eq!(s.tick(true, true, 0), AutoAction::Start);
        assert_eq!(s.tick(true, true, 3_000), AutoAction::None);
        assert_eq!(s.session.as_deref(), Some("s1"));
    }

    #[test]
    fn short_disconnect_resumes_same_session() {
        let mut s = Sim::new();
        s.tick(true, true, 0);
        assert_eq!(s.tick(true, false, 10_000), AutoAction::WaitForReconnect { pause: true });
        assert_eq!(s.tick(true, false, 20_000), AutoAction::None);
        assert_eq!(s.tick(true, true, 30_000), AutoAction::Reconnected { resume: true });
        assert_eq!(s.session.as_deref(), Some("s1"));
        assert_eq!(s.state, RecordingState::Recording);
    }

    #[test]
    fn long_disconnect_stops_and_next_meeting_is_a_new_session() {
        let mut s = Sim::new();
        s.tick(true, true, 0);
        s.tick(true, false, 10_000);
        assert_eq!(s.tick(true, false, 40_000), AutoAction::Stop);
        assert_eq!(s.state, RecordingState::Idle);
        assert_eq!(s.tick(true, true, 50_000), AutoAction::Start);
        assert_eq!(s.session.as_deref(), Some("s2"));
    }

    #[test]
    fn zero_grace_saves_without_entering_reconnect_wait() {
        let mut s = Sim::new();
        s.grace_ms = 0;
        s.tick(true, true, 0);
        assert_eq!(s.tick(true, false, 3_000), AutoAction::Stop);
        assert_eq!(s.state, RecordingState::Idle);
    }

    #[test]
    fn reconnect_after_deadline_finalizes_the_old_recording() {
        let mut s = Sim::new();
        s.tick(true, true, 0);
        s.tick(true, false, 3_000);
        assert_eq!(s.tick(true, true, 33_000), AutoAction::Stop);
        assert_eq!(s.tick(true, true, 36_000), AutoAction::Start);
        assert_eq!(s.session.as_deref(), Some("s2"));
    }

    #[test]
    fn user_stop_during_meeting_suppresses_until_meeting_ends() {
        let mut s = Sim::new();
        s.tick(true, true, 0);
        s.user_stop();
        assert_eq!(s.tick(true, true, 3_000), AutoAction::None);
        assert_eq!(s.tick(true, true, 6_000), AutoAction::None);
        assert_eq!(s.tick(true, false, 9_000), AutoAction::None);
        assert_eq!(s.tick(true, true, 12_000), AutoAction::Start);
    }

    #[test]
    fn manual_recordings_are_left_alone() {
        let mut s = Sim::new();
        s.state = RecordingState::Recording;
        s.session = Some("manual".into());
        assert_eq!(s.tick(true, true, 0), AutoAction::None);
        assert_eq!(s.tick(true, false, 3_000), AutoAction::None);
        assert_eq!(s.tick(true, false, 60_000), AutoAction::None);
        assert_eq!(s.session.as_deref(), Some("manual"));
    }

    #[test]
    fn user_pause_is_not_overridden_by_resume() {
        let mut s = Sim::new();
        s.tick(true, true, 0);
        s.state = RecordingState::Paused; // user pressed pause
        assert_eq!(s.tick(true, true, 3_000), AutoAction::None);
        assert_eq!(s.tick(true, false, 6_000), AutoAction::WaitForReconnect { pause: false });
        assert_eq!(s.tick(true, true, 9_000), AutoAction::Reconnected { resume: false });
        assert_eq!(s.state, RecordingState::Paused);
    }

    #[test]
    fn failed_start_is_not_retried_in_the_same_meeting() {
        let mut s = Sim::new();
        let a = s.auto.step(AutoInput {
            class: None,
            now: NaiveDateTime::default(),
            quiet: false,
            heard: false,
            enabled: true,
            auto_stop: true,
            can_start: true,
            meeting_open: true,
            state: &RecordingState::Idle,
            active_session_id: None,
            now_ms: 0,
            grace_ms: 30_000,
        });
        assert_eq!(a, AutoAction::Start);
        s.auto.start_failed();
        assert_eq!(s.tick(true, true, 3_000), AutoAction::None);
        s.tick(true, false, 6_000);
        assert_eq!(s.tick(true, true, 9_000), AutoAction::Start);
    }

    #[test]
    fn timetable_auto_starts_stops_and_respects_user_stop() {
        let mut tt = TimetableAutoRecorder::default();
        // Disabled -> never starts
        assert_eq!(
            tt.step(TimetableInput {
                enabled: false,
                occurrence_key: Some("2026-12-17:4:Law"),
                state: &RecordingState::Idle,
                active_session_id: None,
            }),
            TimetableAction::None
        );
        // Enabled + active class -> Start
        assert_eq!(
            tt.step(TimetableInput {
                enabled: true,
                occurrence_key: Some("2026-12-17:4:Law"),
                state: &RecordingState::Idle,
                active_session_id: None,
            }),
            TimetableAction::Start
        );
        tt.started("s1".into(), "2026-12-17:4:Law".into());
        // Same class continues -> None
        assert_eq!(
            tt.step(TimetableInput {
                enabled: true,
                occurrence_key: Some("2026-12-17:4:Law"),
                state: &RecordingState::Recording,
                active_session_id: Some("s1"),
            }),
            TimetableAction::None
        );
        // User stops manually -> suppressed for same class
        assert_eq!(
            tt.step(TimetableInput {
                enabled: true,
                occurrence_key: Some("2026-12-17:4:Law"),
                state: &RecordingState::Idle,
                active_session_id: None,
            }),
            TimetableAction::None
        );
        // Next class starts -> Start
        assert_eq!(
            tt.step(TimetableInput {
                enabled: true,
                occurrence_key: Some("2026-12-17:5:Ethics"),
                state: &RecordingState::Idle,
                active_session_id: None,
            }),
            TimetableAction::Start
        );
        tt.started("s2".into(), "2026-12-17:5:Ethics".into());
        // Class ends -> Stop
        assert_eq!(
            tt.step(TimetableInput {
                enabled: true,
                occurrence_key: None,
                state: &RecordingState::Recording,
                active_session_id: Some("s2"),
            }),
            TimetableAction::Stop
        );
    }

    #[test]
    fn a_hidden_meeting_keeps_a_recording_but_never_starts_one() {
        let mut auto = ZoomAutoRecorder::default();
        let mut step = |can_start, meeting_open, state: RecordingState, session: Option<&str>, now_ms| {
            let action = auto.step(AutoInput {
                class: None,
                now: NaiveDateTime::default(),
                quiet: false,
                heard: false,
                enabled: true,
                auto_stop: true,
                can_start,
                meeting_open,
                state: &state,
                active_session_id: session,
                now_ms,
                grace_ms: 10_000,
            });
            if action == AutoAction::Start {
                auto.started("s1".into());
            }
            action
        };
        assert_eq!(step(false, true, RecordingState::Idle, None, 0), AutoAction::None);
        assert_eq!(step(true, true, RecordingState::Idle, None, 3_000), AutoAction::Start);
        // Minimised for a long time: still the same meeting.
        assert_eq!(step(false, true, RecordingState::Recording, Some("s1"), 60_000), AutoAction::None);
        assert_eq!(step(false, false, RecordingState::Recording, Some("s1"), 63_000), AutoAction::WaitForReconnect { pause: true });
        assert_eq!(step(false, false, RecordingState::Paused, Some("s1"), 73_000), AutoAction::Stop);
    }

    #[test]
    fn a_meeting_left_open_after_class_is_split_at_the_next_class() {
        let at = |h: u32, m: u32| chrono::NaiveDate::from_ymd_opt(2026, 12, 25).unwrap().and_hms_opt(h, m, 0).unwrap();
        let second = ClassRef { key: "2".into(), ends_at: at(11, 50) };
        let fourth = ClassRef { key: "4".into(), ends_at: at(15, 50) };
        let mut auto = ZoomAutoRecorder::default();
        let mut step = |class: Option<&ClassRef>, now, quiet, heard, state: RecordingState, session: Option<&str>| {
            let action = auto.step(AutoInput {
                class,
                now,
                quiet,
                heard,
                enabled: true,
                auto_stop: true,
                can_start: true,
                meeting_open: true,
                state: &state,
                active_session_id: session,
                now_ms: 0,
                grace_ms: 10_000,
            });
            if action == AutoAction::Start {
                auto.started("s".into());
            }
            action
        };
        use RecordingState::{Idle, Recording};
        assert_eq!(step(Some(&second), at(10, 15), false, false, Idle, None), AutoAction::Start);
        // Silence during class, or talk past its end, keeps the recording.
        assert_eq!(step(Some(&second), at(11, 0), true, false, Recording, Some("s")), AutoAction::None);
        assert_eq!(step(None, at(11, 55), false, false, Recording, Some("s")), AutoAction::None);
        assert_eq!(step(None, at(12, 0), true, false, Recording, Some("s")), AutoAction::ClassEnded);
        // Still in the meeting: wait for another class, and for someone to speak.
        assert_eq!(step(None, at(12, 30), false, true, Idle, None), AutoAction::None);
        assert_eq!(step(Some(&fourth), at(14, 5), false, false, Idle, None), AutoAction::None);
        assert_eq!(step(Some(&fourth), at(14, 18), false, true, Idle, None), AutoAction::Start);
    }

    #[test]
    fn a_class_that_ends_right_after_the_start_is_still_remembered() {
        let at = |h: u32, m: u32| chrono::NaiveDate::from_ymd_opt(2026, 12, 25).unwrap().and_hms_opt(h, m, 0).unwrap();
        let second = ClassRef { key: "2".into(), ends_at: at(11, 50) };
        let mut auto = ZoomAutoRecorder::default();
        let input = |class, now, quiet, state, session| AutoInput {
            class,
            now,
            quiet,
            heard: false,
            enabled: true,
            auto_stop: true,
            can_start: true,
            meeting_open: true,
            state,
            active_session_id: session,
            now_ms: 0,
            grace_ms: 10_000,
        };
        let (idle, recording) = (RecordingState::Idle, RecordingState::Recording);
        assert_eq!(auto.step(input(Some(&second), at(11, 49), false, &idle, None)), AutoAction::Start);
        auto.started("s".into());
        assert_eq!(auto.step(input(None, at(11, 56), true, &recording, Some("s"))), AutoAction::ClassEnded);
        // The user paused before the stop went through: the recording stays ours.
        auto.class_end_declined("s".into());
        assert!(!auto.is_standby());
        assert_eq!(auto.step(input(None, at(11, 57), true, &recording, Some("s"))), AutoAction::ClassEnded);
    }

    #[test]
    fn auto_stop_disabled_keeps_recording_when_meeting_ends() {
        let mut s = Sim::new();
        s.auto_stop = false;
        assert_eq!(s.tick(true, true, 0), AutoAction::Start);
        assert_eq!(s.tick(true, false, 10_000), AutoAction::None);
        assert_eq!(s.tick(true, false, 90_000), AutoAction::None);
        assert_eq!(s.state, RecordingState::Recording);
        assert_eq!(s.session.as_deref(), Some("s1"));
    }

    #[test]
    fn timetable_auto_joiner_fires_once_and_skips_when_already_in_meeting() {
        let mut joiner = TimetableAutoJoiner::default();
        assert!(!joiner.should_join(false, Some("2026-12-17:4:Law"), true, false));
        assert!(!joiner.should_join(true, Some("2026-12-17:4:Law"), false, false));
        assert!(!joiner.should_join(true, Some("2026-12-17:4:Law"), true, true));
        assert!(joiner.should_join(true, Some("2026-12-17:4:Law"), true, false));
        joiner.mark_attempted("2026-12-17:4:Law");
        assert!(!joiner.should_join(true, Some("2026-12-17:4:Law"), true, false));
        assert!(joiner.should_join(true, Some("2026-12-17:5:Ethics"), true, false));
    }

    #[test]
    fn excluded_online_courses_are_skipped_by_auto_join() {
        let excluded = vec!["オンデマンド講義".to_string()];
        assert!(!is_course_auto_join_enabled("オンデマンド講義", &excluded));
        assert!(is_course_auto_join_enabled("法律の起源と現代社会に生きる法律", &excluded));
        assert!(is_course_auto_join_enabled("オンデマンド講義", &[]));
    }
}
