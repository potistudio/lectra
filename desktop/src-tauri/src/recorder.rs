use crate::models::RecordingState;
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum RecorderError {
    #[error("Invalid recording state transition from {from:?} to {to:?}")]
    InvalidTransition {
        from: RecordingState,
        to: RecordingState,
    },
    #[error("Zoom SDK unavailable; switch to manual mode")]
    ZoomSdkUnavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ZoomMeetingEvent {
    pub meeting_id: String,
    pub title: Option<String>,
    pub in_meeting: bool,
    pub recording_permitted: bool,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ZoomDetectorAction {
    NoOp,
    StartNewSession { meeting_id: String, title: String },
    ResumeCurrentSession { meeting_id: String },
    PauseForReconnectGrace { meeting_id: String, grace_ms: i64 },
    FinalizeSession { meeting_id: String },
    FallbackToManual { reason: String },
}

/// Recording state machine (SPEC-01 §3.4):
/// idle -> detecting -> recording <-> paused -> finalizing -> finalized (or interrupted)
#[derive(Debug, Clone)]
pub struct RecordingController {
    state: RecordingState,
    active_session_id: Option<String>,
    active_meeting_id: Option<String>,
    disconnected_at_ms: Option<i64>,
    reconnect_grace_ms: i64,
    auto_record_enabled: bool,
    sdk_available: bool,
}

impl Default for RecordingController {
    fn default() -> Self {
        Self {
            state: RecordingState::Idle,
            active_session_id: None,
            active_meeting_id: None,
            disconnected_at_ms: None,
            reconnect_grace_ms: 30_000, // SPEC-01 §3.2 initial 30s grace window
            auto_record_enabled: false, // SPEC-01 §3.1 default OFF
            sdk_available: false,
        }
    }
}

impl RecordingController {
    pub fn state(&self) -> &RecordingState {
        &self.state
    }

    pub fn active_session_id(&self) -> Option<&str> {
        self.active_session_id.as_deref()
    }

    pub fn set_auto_record(&mut self, enabled: bool) {
        self.auto_record_enabled = enabled;
    }

    pub fn sdk_available(&self) -> bool {
        self.sdk_available
    }

    pub fn set_sdk_available(&mut self, available: bool) {
        self.sdk_available = available;
    }

    pub fn set_reconnect_grace_ms(&mut self, grace_ms: i64) {
        self.reconnect_grace_ms = grace_ms.max(0);
    }

    pub fn transition(&mut self, next: RecordingState) -> Result<(), RecorderError> {
        let valid = matches!(
            (&self.state, &next),
            (RecordingState::Idle, RecordingState::Detecting)
                | (RecordingState::Idle, RecordingState::Recording)
                | (RecordingState::Detecting, RecordingState::Recording)
                | (RecordingState::Detecting, RecordingState::Idle)
                | (RecordingState::Recording, RecordingState::Paused)
                | (RecordingState::Paused, RecordingState::Recording)
                | (RecordingState::Recording, RecordingState::Finalizing)
                | (RecordingState::Paused, RecordingState::Finalizing)
                | (RecordingState::Finalizing, RecordingState::Finalized)
                | (RecordingState::Recording, RecordingState::Interrupted)
                | (RecordingState::Paused, RecordingState::Interrupted)
                | (RecordingState::Finalizing, RecordingState::Interrupted)
                | (RecordingState::Finalized, RecordingState::Idle)
                | (RecordingState::Interrupted, RecordingState::Idle)
        );
        if !valid {
            return Err(RecorderError::InvalidTransition {
                from: self.state.clone(),
                to: next,
            });
        }
        self.state = next;
        if matches!(self.state, RecordingState::Idle | RecordingState::Finalized) {
            self.active_session_id = None;
            self.active_meeting_id = None;
            self.disconnected_at_ms = None;
        }
        Ok(())
    }

    pub fn start_manual(&mut self, session_id: String) -> Result<(), RecorderError> {
        self.transition(RecordingState::Recording)?;
        self.active_session_id = Some(session_id);
        Ok(())
    }

    /// recording -> paused (e.g. a break during class).
    pub fn pause(&mut self) -> Result<(), RecorderError> {
        self.transition(RecordingState::Paused)
    }

    /// paused -> recording.
    pub fn resume(&mut self) -> Result<(), RecorderError> {
        self.transition(RecordingState::Recording)
    }

    /// recording|paused -> finalizing -> finalized -> idle. Returns the finished session id.
    pub fn finalize(&mut self) -> Result<Option<String>, RecorderError> {
        let session_id = self.active_session_id.clone();
        self.transition(RecordingState::Finalizing)?;
        self.transition(RecordingState::Finalized)?;
        self.transition(RecordingState::Idle)?;
        Ok(session_id)
    }

    /// Mark a capture failure; partial data stays on disk and can be recovered.
    pub fn interrupt(&mut self) -> Result<Option<String>, RecorderError> {
        let session_id = self.active_session_id.clone();
        self.transition(RecordingState::Interrupted)?;
        Ok(session_id)
    }

    pub fn is_capturing(&self) -> bool {
        self.state == RecordingState::Recording
    }

    /// Handle Zoom Plugin SDK meeting notifications (deduplication, reconnect grace, no bypass).
    /// No SDK is connected yet, so only tests call this; the app detects meetings in `zoom_window.rs`.
    pub fn handle_zoom_event(&mut self, event: &ZoomMeetingEvent) -> ZoomDetectorAction {
        if !self.sdk_available {
            return ZoomDetectorAction::FallbackToManual {
                reason: "Zoom Plugin SDK unavailable or version mismatch".to_string(),
            };
        }
        if !self.auto_record_enabled {
            return ZoomDetectorAction::NoOp;
        }

        if event.in_meeting {
            // Never bypass meeting recording permission (SPEC-01 §3.2)
            if !event.recording_permitted {
                return ZoomDetectorAction::NoOp;
            }

            if self.active_meeting_id.as_deref() == Some(event.meeting_id.as_str()) {
                // Reconnected within grace period -> resume same session instead of duplicate start
                if let Some(disc_ms) = self.disconnected_at_ms {
                    if event.timestamp_ms - disc_ms <= self.reconnect_grace_ms {
                        self.disconnected_at_ms = None;
                        if self.state == RecordingState::Paused {
                            let _ = self.transition(RecordingState::Recording);
                        }
                        return ZoomDetectorAction::ResumeCurrentSession {
                            meeting_id: event.meeting_id.clone(),
                        };
                    }
                }
                // Duplicate join notification for already active meeting -> prevent double start
                return ZoomDetectorAction::NoOp;
            }

            self.active_meeting_id = Some(event.meeting_id.clone());
            self.disconnected_at_ms = None;
            return ZoomDetectorAction::StartNewSession {
                meeting_id: event.meeting_id.clone(),
                title: event
                    .title
                    .clone()
                    .unwrap_or_else(|| format!("Zoom Meeting {}", event.meeting_id)),
            };
        } else if self.active_meeting_id.as_deref() == Some(event.meeting_id.as_str()) {
            match self.disconnected_at_ms {
                None => {
                    self.disconnected_at_ms = Some(event.timestamp_ms);
                    if self.state == RecordingState::Recording {
                        let _ = self.transition(RecordingState::Paused);
                    }
                    return ZoomDetectorAction::PauseForReconnectGrace {
                        meeting_id: event.meeting_id.clone(),
                        grace_ms: self.reconnect_grace_ms,
                    };
                }
                Some(disc_ms) if event.timestamp_ms - disc_ms > self.reconnect_grace_ms => {
                    self.disconnected_at_ms = None;
                    self.active_meeting_id = None;
                    return ZoomDetectorAction::FinalizeSession {
                        meeting_id: event.meeting_id.clone(),
                    };
                }
                _ => return ZoomDetectorAction::NoOp,
            }
        }

        ZoomDetectorAction::NoOp
    }
}
