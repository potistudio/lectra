//! Automatic local processing after a recording or an audio import is saved: CrispASR
//! transcription first, then a summary of the new transcript (SPEC-01 ordinary flow).
//!
//! - Runs on its own thread, so the stop/import commands return immediately.
//! - Local engines only (Default Deny): transcription is the native CrispASR path
//!   (`AppState::transcribe_session`), the summary runs only when the summary engine is local
//!   (`extractive` or `builtin`); a cloud engine is never called automatically.
//! - The summary starts only after the ASR job succeeded. Every outcome is visible through the
//!   persistent jobs (`asr` / `summarize`) and the `session-processing-updated` event.
//! - Original audio and the unedited ASR revision are never modified (only new rows are added).

use crate::commands::{AppState, TranscribeOutcome};
use crate::models::{ExecutionTarget, Job, JobKind, JobStatus, RecordingState, SessionSource};
use serde::Serialize;
use std::collections::HashSet;
use std::sync::{Mutex, MutexGuard, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

/// Event emitted when processing of a session starts, changes step, or finishes.
pub const EVENT: &str = "session-processing-updated";
/// Standard summary template (same id the session screen uses by default).
pub const SUMMARY_TEMPLATE_ID: &str = "講義要約";

#[derive(Debug, Clone, Serialize)]
pub struct ProcessingEvent {
    pub session_id: String,
}

/// What the automatic run did; `skipped` explains a run that stopped without a failed job.
#[derive(Debug, Default)]
pub struct AutoProcessReport {
    pub asr: Option<Job>,
    pub summary: Option<Job>,
    pub skipped: Option<String>,
}

/// Why the configured summary engine may not run automatically (None = it may).
/// Respects the engine the user explicitly configured in settings (including `cloud`).
pub fn auto_summary_block_reason(summary_engine: &str) -> Option<String> {
    auto_summary_block_reason_localized(summary_engine, "ja")
}

pub fn auto_summary_block_reason_localized(summary_engine: &str, locale: &str) -> Option<String> {
    match summary_engine {
        "extractive" | "builtin" | "cloud" => None,
        other => Some(if locale == "en" {
            format!("Unsupported summary engine: {other}")
        } else {
            format!("未対応の要約エンジンです（{other}）")
        }),
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Sessions with an automatic run in progress (one run per session at a time).
fn in_flight() -> &'static Mutex<HashSet<String>> {
    static SET: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    SET.get_or_init(|| Mutex::new(HashSet::new()))
}

struct InFlight(String);

impl InFlight {
    fn acquire(session_id: &str) -> Option<Self> {
        lock(in_flight()).insert(session_id.to_string()).then(|| Self(session_id.to_string()))
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        lock(in_flight()).remove(&self.0);
    }
}

/// Start the automatic run for a saved session in the background.
pub fn spawn(app: AppHandle, session_id: String) {
    let spawned = std::thread::Builder::new().name("lectra-auto-process".into()).spawn(move || {
        let state = app.state::<AppState>();
        let notify = || {
            let _ = app.emit(EVENT, ProcessingEvent { session_id: session_id.clone() });
        };
        let report = run(&state, &session_id, &notify, |s, sid| {
            let model_id = s.get_app_settings()?.asr_model_id;
            s.transcribe_session_with_start(sid, &model_id, "auto", &notify)
        });
        if let Some(reason) = report.skipped {
            eprintln!("[lectra] automatic processing skipped: {}", crate::policy::redact_log_message(&reason));
        }
    });
    if let Err(e) = spawned {
        eprintln!("[lectra] automatic processing could not start: {e}");
    }
}

/// Transcribe (through `transcribe`), then summarize. `notify` is called at every state change.
pub fn run<F>(state: &AppState, session_id: &str, notify: &dyn Fn(), transcribe: F) -> AutoProcessReport
where
    F: FnOnce(&AppState, &str) -> Result<TranscribeOutcome, String>,
{
    let mut report = AutoProcessReport::default();
    let Some(_guard) = InFlight::acquire(session_id) else {
        report.skipped = Some("automatic processing is already running for this session".into());
        return report;
    };
    let source = match lock(&state.store).get_session(session_id) {
        Ok(s) if s.recording_state == RecordingState::Finalized => s.source,
        Ok(s) => {
            report.skipped = Some(format!("session is not saved yet ({:?})", s.recording_state));
            return report;
        }
        Err(e) => {
            report.skipped = Some(e.to_string());
            return report;
        }
    };
    if source != SessionSource::File {
        match state.get_app_settings() {
            Ok(s) if s.ai_profile == "recording_only" => return report,
            Ok(_) => {}
            Err(e) => {
                report.skipped = Some(e);
                return report;
            }
        }
    }

    notify();
    let outcome = transcribe(state, session_id);
    notify();
    let asr = match outcome {
        Ok(outcome) => outcome.job,
        // Not a job failure (e.g. a manual transcription is already running): leave it to that run.
        Err(e) => {
            report.skipped = Some(e);
            return report;
        }
    };
    let revision_id = asr.result_ref.clone().filter(|_| asr.status == JobStatus::Succeeded);
    report.asr = Some(asr);
    let Some(revision_id) = revision_id else {
        return report;
    };

    report.summary = summarize(state, session_id, &revision_id, notify, &mut report.skipped, false);
    report
}

pub(crate) fn summarize(
    state: &AppState,
    session_id: &str,
    revision_id: &str,
    notify: &dyn Fn(),
    skipped: &mut Option<String>,
    retry: bool,
) -> Option<Job> {
    let (engine, locale) = match state.get_app_settings() {
        Ok(s) => (
            s.summary_engine,
            if s.language == "en" { "en".to_string() } else { "ja".to_string() },
        ),
        Err(e) => {
            *skipped = Some(e);
            return None;
        }
    };
    if engine == "none" {
        return None;
    }
    let (job, block) = {
        let store = lock(&state.store);
        let key = format!("auto-summary:{session_id}:{revision_id}:{SUMMARY_TEMPLATE_ID}");
        let job = match store.enqueue_job(&key, session_id, JobKind::Summarize, Some(revision_id.into()), ExecutionTarget::Local) {
            Ok(job) => job,
            Err(e) => {
                *skipped = Some(e.to_string());
                return None;
            }
        };
        // A Running job here is a leftover from an interrupted run (this run holds the session guard).
        // Skip if already succeeded or if a fallback summary was already persisted for this revision.
        if job.status == JobStatus::Succeeded
            || (!retry && job.result_ref.is_some())
            || (retry && job.status == JobStatus::Running)
        {
            return Some(job);
        }
        let block = auto_summary_block_reason_localized(&engine, &locale);
        let next = if block.is_some() { JobStatus::Cancelled } else { JobStatus::Running };
        match store.update_job_status(&job.job_id, next, None, block.as_deref()) {
            Ok(job) => (job, block),
            Err(e) => {
                *skipped = Some(e.to_string());
                return None;
            }
        }
    };
    notify();
    if block.is_some() {
        return Some(job);
    }

    let result = state.create_automatic_summary(session_id, revision_id, SUMMARY_TEMPLATE_ID);
    let store = lock(&state.store);
    let finished = match result {
        // If the configured LLM failed and fell back to extractive, mark the job as Failed so an
        // errored job is never reported as "Done".
        Ok(o) => {
            let status = if o.used_fallback || o.fallback_reason.is_some() {
                JobStatus::Failed
            } else {
                JobStatus::Succeeded
            };
            store.update_job_status(
                &job.job_id,
                status,
                Some(&o.summary.summary_id),
                o.fallback_reason
                    .map(|r| format!("fallback (extractive): {r}"))
                    .as_deref(),
            )
        }
        Err(e) => store.update_job_status(&job.job_id, JobStatus::Failed, None, Some(&e)),
    };
    drop(store);
    notify();
    match finished {
        Ok(job) => Some(job),
        Err(e) => {
            *skipped = Some(e.to_string());
            Some(job)
        }
    }
}
