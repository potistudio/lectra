//! Automatic Zoom recording driven by meeting-window detection (`AppSettings::zoom_auto_start`,
//! off by default; SPEC-01 §3.1–3.2).
//!
//! [`ZoomAutoRecorder::step`] is a pure decision function, polled every few seconds:
//! - a meeting window appears while the recorder is idle → start a Zoom-audio recording;
//! - the meeting window disappears → finalize immediately if grace is zero, otherwise wait for
//!   reconnection with capture paused; return before the deadline to continue the same session;
//! - recordings the user started or stopped by hand are never touched: stopping an automatic
//!   recording while still in the meeting suppresses auto start until that meeting ends;
//! - a failed start is not retried until the meeting ends (no error loop).
//!
//! Zoom merely running (home/lobby windows) never counts as a meeting (see `zoom_window`).

use crate::commands::AppState;
use crate::models::RecordingState;
use serde::Serialize;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

const POLL: Duration = Duration::from_secs(3);
/// Event the UI listens to (refresh state, show a notice or the error).
pub const EVENT: &str = "zoom-auto-record";

#[derive(Debug, Clone, Serialize)]
pub struct AutoEvent {
    /// `started` | `waiting_for_reconnect` | `reconnected` | `resumed` | `stopped` | `error`
    pub kind: &'static str,
    pub session_id: Option<String>,
    pub message: Option<String>,
}

/// Poll Zoom meeting windows and drive automatic recordings. Runs on its own thread for the
/// lifetime of the app; does nothing (and never probes windows) while the setting is off.
pub fn run_loop(app: AppHandle) {
    let mut auto = ZoomAutoRecorder::default();
    let epoch = Instant::now();
    loop {
        std::thread::sleep(POLL);
        let state = app.state::<AppState>();
        let Ok(settings) = state.get_app_settings() else { continue };
        let status = if settings.zoom_auto_start {
            let Ok(courses) = state.list_courses() else { continue };
            Some(crate::zoom_window::detect_zoom_meeting(&courses))
        } else {
            None
        };
        let in_meeting = status.as_ref().is_some_and(|s| s.in_meeting);
        let rec_state = state.recording_state();
        let active = state.active_session_id();
        let action = auto.step(AutoInput {
            enabled: settings.zoom_auto_start,
            in_meeting,
            state: &rec_state,
            active_session_id: active.as_deref(),
            now_ms: epoch.elapsed().as_millis() as i64,
            grace_ms: settings.reconnect_grace_ms,
        });
        let event = match action {
            AutoAction::None => continue,
            AutoAction::Start => {
                let status = status.unwrap_or_default();
                let title = status
                    .suggested_title
                    .filter(|t| settings.zoom_auto_fill_title && !crate::zoom_window::is_generic_meeting_title(t))
                    .unwrap_or_else(|| format!("Zoom 会議 {}", chrono::Local::now().format("%Y-%m-%d %H:%M")));
                let started = crate::commands::zoom_capture_source().and_then(|source| {
                    state.start_recording(&title, status.matched_course_id.clone(), vec!["zoom".into(), "auto".into()], Some(source))
                });
                match started {
                    Ok(session) => {
                        auto.started(session.session_id.clone());
                        AutoEvent { kind: "started", session_id: Some(session.session_id), message: Some(title) }
                    }
                    Err(e) => {
                        auto.start_failed();
                        AutoEvent { kind: "error", session_id: None, message: Some(e) }
                    }
                }
            }
            AutoAction::WaitForReconnect { pause } => {
                let result = if pause { state.pause_recording().map(|_| ()) } else { Ok(()) };
                outcome(result, "waiting_for_reconnect", active)
            }
            AutoAction::Reconnected { resume } => {
                let result = if resume { state.resume_recording().map(|_| ()) } else { Ok(()) };
                outcome(result, if resume { "resumed" } else { "reconnected" }, active)
            }
            AutoAction::Stop => {
                let Some(session_id) = active else { continue };
                let result = match state.stop_recording_for(&session_id) {
                    Ok(false) => continue, // Already saved or replaced by a manual recording.
                    Ok(true) => Ok(()),
                    Err(error) => Err(error),
                };
                // Saved by the automatic stop (after the reconnect grace, if any): process it.
                crate::auto_process::spawn(app.clone(), session_id.clone());
                outcome(result, "stopped", Some(session_id))
            }
        };
        let _ = app.emit(EVENT, event);
    }
}

fn outcome(result: Result<(), String>, kind: &'static str, session_id: Option<String>) -> AutoEvent {
    match result {
        Ok(()) => AutoEvent { kind, session_id, message: None },
        Err(e) => AutoEvent { kind: "error", session_id, message: Some(e) },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutoAction {
    None,
    Start,
    WaitForReconnect { pause: bool },
    Reconnected { resume: bool },
    Stop,
}

#[derive(Debug, Clone, Copy)]
pub struct AutoInput<'a> {
    pub enabled: bool,
    pub in_meeting: bool,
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
}

impl ZoomAutoRecorder {
    pub fn step(&mut self, i: AutoInput<'_>) -> AutoAction {
        // The user stopped (or replaced) our recording: let go, and stay out of this meeting.
        if let Some(own) = &self.auto_session {
            if i.active_session_id != Some(own.as_str()) {
                self.release();
                if i.in_meeting {
                    self.suppressed = true;
                }
            }
        }
        if !i.in_meeting && self.auto_session.is_none() {
            self.suppressed = false;
        }
        if !i.enabled {
            return AutoAction::None;
        }
        if self.auto_session.is_some()
            && (self.missing_since_ms.is_some_and(|since| i.now_ms - since >= i.grace_ms)
                || (!i.in_meeting && i.grace_ms == 0))
        {
            self.release();
            return AutoAction::Stop;
        }
        match (self.auto_session.is_some(), i.in_meeting) {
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
        self.missing_since_ms = None;
        self.paused_by_auto = false;
    }

    /// Starting failed (e.g. Zoom audio unavailable): do not retry during this meeting.
    pub fn start_failed(&mut self) {
        self.suppressed = true;
    }

    fn release(&mut self) {
        self.auto_session = None;
        self.missing_since_ms = None;
        self.paused_by_auto = false;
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
    }

    impl Sim {
        fn new() -> Self {
            Self { auto: ZoomAutoRecorder::default(), state: RecordingState::Idle, session: None, next_id: 0, grace_ms: 30_000 }
        }

        /// One poll; applies the action like the app would and returns it.
        fn tick(&mut self, enabled: bool, in_meeting: bool, now_ms: i64) -> AutoAction {
            let action = self.auto.step(AutoInput {
                enabled,
                in_meeting,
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
            enabled: true,
            in_meeting: true,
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
}
