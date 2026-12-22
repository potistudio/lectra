//! Automatic transcription → summary after save (`auto_process`). No models, network or worker:
//! the ASR step is faked through `run`'s `transcribe` parameter, except where the real native
//! path is expected to fail (no CrispASR runtime installed).

use crate::auto_process::{auto_summary_block_reason, run};
use crate::commands::{AppState, TranscribeOutcome};
use crate::models::*;
use crate::storage::LocalStore;
use crate::worker_bridge::WorkerConfig;
use std::cell::Cell;
use tempfile::{tempdir, TempDir};
use uuid::Uuid;

fn state() -> (TempDir, AppState) {
    let dir = tempdir().unwrap();
    let worker = WorkerConfig {
        program: "lectra-worker-binary-that-does-not-exist".into(),
        args: vec![],
        cwd: None,
        env: vec![],
        request_timeout_ms: 2_000,
        max_restarts: 1,
    };
    let state = AppState::new(LocalStore::open(dir.path()).unwrap(), worker);
    (dir, state)
}

fn saved_session(state: &AppState) -> String {
    let sid = state.start_manual_recording("自動処理テスト", None, vec![]).unwrap().session_id;
    state.append_recording_chunk("mic", 0, 30_000, 16_000, 1, 0, "audio/wav", "wav", b"pcm").unwrap();
    state.stop_recording().unwrap();
    sid
}

#[test]
fn recording_only_skips_automatic_processing() {
    let (_dir, state) = state();
    let mut settings = state.get_app_settings().unwrap();
    settings.ai_profile = "recording_only".into();
    settings.auto_transcribe_after_recording = false;
    state.save_app_settings(&settings).unwrap();
    let sid = saved_session(&state);
    let report = run(&state, &sid, &|| {}, |_, _| panic!("unexpected ASR"));
    assert!(report.asr.is_none() && report.summary.is_none());
}

#[test]
fn disabled_summaries_keep_transcription_without_creating_a_summary_job() {
    let (_dir, state) = state();
    let mut settings = state.get_app_settings().unwrap();
    settings.summary_engine = "none".into();
    state.save_app_settings(&settings).unwrap();
    let sid = saved_session(&state);
    let report = run(&state, &sid, &|| {}, fake_asr);
    assert_eq!(report.asr.unwrap().status, JobStatus::Succeeded);
    assert!(report.summary.is_none());
    assert!(jobs(&state, &sid, JobKind::Summarize).is_empty());
}

fn jobs(state: &AppState, sid: &str, kind: JobKind) -> Vec<Job> {
    let store = state.store.lock().unwrap();
    store.list_jobs().unwrap().into_iter().filter(|j| j.session_id == sid && j.kind == kind).collect()
}

/// Stands in for CrispASR: one succeeded ASR job with a verbatim revision.
fn fake_asr(state: &AppState, sid: &str) -> Result<TranscribeOutcome, String> {
    let store = state.store.lock().unwrap();
    let job = store.enqueue_job(&format!("asr-test:{sid}"), sid, JobKind::Asr, None, ExecutionTarget::Local).unwrap();
    if job.status == JobStatus::Succeeded {
        return Ok(TranscribeOutcome { job, revision: None, set_as_current: false, adapter: serde_json::Value::Null, reused_existing: false });
    }
    store.update_job_status(&job.job_id, JobStatus::Running, None, None).unwrap();
    let revision = TranscriptRevision {
        revision_id: Uuid::new_v4().to_string(),
        session_id: sid.into(),
        parent_revision_id: None,
        created_at: chrono::Utc::now().to_rfc3339(),
        origin: TranscriptOrigin::Asr,
        model_id: Some("test-asr".into()),
        model_revision: Some("simulated".into()),
        runtime: Some("test".into()),
        transcript_mode: TranscriptMode::Verbatim,
        segments: vec![Segment {
            segment_id: Uuid::new_v4().to_string(),
            start_ms: 0,
            end_ms: 30_000,
            speaker_id: None,
            speaker_kind: "unknown".into(),
            language: Some("ja".into()),
            verbatim: "今週の課題はレポートの提出です。".into(),
            clean: None,
            edited: None,
            words: vec![],
        }],
    };
    let job = store.finish_asr_job(&job.job_id, &revision, true).unwrap();
    Ok(TranscribeOutcome { job, revision: Some(revision), set_as_current: true, adapter: serde_json::Value::Null, reused_existing: false })
}

#[test]
fn configured_summary_engines_are_allowed_automatically() {
    assert_eq!(auto_summary_block_reason("extractive"), None);
    assert_eq!(auto_summary_block_reason("builtin"), None);
    assert_eq!(auto_summary_block_reason("cloud"), None);
    assert!(auto_summary_block_reason("unknown_engine").is_some());
}

#[test]
fn successful_asr_is_followed_by_one_summary_and_reruns_do_not_duplicate() {
    let (_dir, state) = state();
    let sid = saved_session(&state);
    let notified = Cell::new(0);
    let report = run(&state, &sid, &|| notified.set(notified.get() + 1), fake_asr);

    assert!(report.skipped.is_none(), "{:?}", report.skipped);
    assert_eq!(report.asr.unwrap().status, JobStatus::Succeeded);
    let summary_job = report.summary.unwrap();
    // Default engine is the built-in AI with no model installed: fail honestly without saving
    // a bogus extractive summary.
    assert_eq!(summary_job.status, JobStatus::Failed);
    assert!(summary_job.error.is_some());
    assert!(notified.get() >= 3, "start, after ASR, after summary");

    let session = state.store.lock().unwrap().get_session(&sid).unwrap();
    let revision_id = session.current_revision_id.unwrap();
    assert_eq!(summary_job.input_revision_id.as_deref(), Some(revision_id.as_str()));
    assert!(state.store.lock().unwrap().list_summaries(&sid).unwrap().is_empty());
    // The unedited ASR revision is untouched.
    let rev = state.store.lock().unwrap().get_transcript_revision(&revision_id).unwrap();
    assert_eq!(rev.segments[0].verbatim, "今週の課題はレポートの提出です。");

    let again = run(&state, &sid, &|| {}, fake_asr);
    assert_eq!(again.summary.unwrap().job_id, summary_job.job_id);
    assert_eq!(jobs(&state, &sid, JobKind::Summarize).len(), 1);
}

#[test]
fn failed_native_asr_is_visible_and_no_summary_runs() {
    let (_dir, state) = state();
    let sid = saved_session(&state);
    // Real native path: no CrispASR runtime is installed in the test data dir.
    let report = run(&state, &sid, &|| {}, |s, sid| s.transcribe_session(sid, "cohere-transcribe-2.0", "auto"));

    let asr = report.asr.unwrap();
    assert_eq!(asr.status, JobStatus::Failed);
    assert!(asr.error.unwrap().contains("CrispASR runtime is not installed"));
    assert!(report.summary.is_none());
    assert!(jobs(&state, &sid, JobKind::Summarize).is_empty());
    assert!(state.store.lock().unwrap().list_summaries(&sid).unwrap().is_empty());
    assert_eq!(state.store.lock().unwrap().list_audio_chunks(&sid).unwrap().len(), 1, "audio kept");
}

#[test]
fn cloud_summary_engine_is_not_blocked_by_local_only_guard() {
    let (_dir, state) = state();
    let mut settings = state.get_app_settings().unwrap();
    settings.summary_engine = "cloud".into();
    settings.cloud_provider = None;
    state.save_app_settings(&settings).unwrap();
    let sid = saved_session(&state);

    let report = run(&state, &sid, &|| {}, fake_asr);
    let job = report.summary.unwrap();
    // Not cancelled by a local-only block; fails cleanly because no cloud provider is set.
    assert_eq!(job.status, JobStatus::Failed);
    assert!(job.error.as_deref().unwrap().contains("プロバイダ"));
    assert!(state.store.lock().unwrap().list_summaries(&sid).unwrap().is_empty());
}

#[test]
fn delete_job_and_clear_finished_jobs_keep_active_jobs() {
    let (_dir, state) = state();
    let sid = saved_session(&state);
    let store = state.store.lock().unwrap();
    let j_done = store.enqueue_job("k-done", &sid, JobKind::Asr, None, ExecutionTarget::Local).unwrap();
    store.update_job_status(&j_done.job_id, JobStatus::Succeeded, None, None).unwrap();
    let j_fail = store.enqueue_job("k-fail", &sid, JobKind::Summarize, None, ExecutionTarget::Local).unwrap();
    store.update_job_status(&j_fail.job_id, JobStatus::Failed, None, Some("boom")).unwrap();
    let j_run = store.enqueue_job("k-run", &sid, JobKind::Embed, None, ExecutionTarget::Local).unwrap();
    store.update_job_status(&j_run.job_id, JobStatus::Running, None, None).unwrap();

    assert!(store.delete_job(&j_done.job_id).unwrap());
    assert!(!store.delete_job(&j_done.job_id).unwrap());
    assert_eq!(store.clear_finished_jobs().unwrap(), 1);
    let remaining = store.list_jobs().unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].job_id, j_run.job_id);
}

#[test]
fn unsaved_or_already_running_sessions_are_skipped() {
    let (_dir, state) = state();
    let recording = state.start_manual_recording("録音中", None, vec![]).unwrap().session_id;
    let report = run(&state, &recording, &|| {}, |_, _| panic!("must not transcribe while recording"));
    assert!(report.skipped.is_some());
    assert_eq!(report.asr.as_ref().unwrap().status, JobStatus::Failed);
    let _ = state.stop_recording();

    let sid = saved_session(&state);
    let report = run(&state, &sid, &|| {}, |s, sid| {
        let nested = run(s, sid, &|| {}, |_, _| panic!("duplicate run"));
        assert!(nested.skipped.is_some());
        assert!(nested.asr.is_none());
        fake_asr(s, sid)
    });
    assert!(report.summary.is_some());
}

#[test]
fn empty_transcript_fails_cleanly_without_fallback_summary() {
    let (_dir, state) = state();
    let sid = saved_session(&state);
    let report = run(&state, &sid, &|| {}, |s, sid| {
        let store = s.store.lock().unwrap();
        let job = store.enqueue_job(&format!("asr-empty:{sid}"), sid, JobKind::Asr, None, ExecutionTarget::Local).unwrap();
        store.update_job_status(&job.job_id, JobStatus::Running, None, None).unwrap();
        let rev = TranscriptRevision {
            revision_id: Uuid::new_v4().to_string(),
            session_id: sid.to_string(),
            parent_revision_id: None,
            created_at: chrono::Utc::now().to_rfc3339(),
            origin: TranscriptOrigin::Asr,
            model_id: Some("test-asr".into()),
            model_revision: Some("simulated".into()),
            runtime: Some("test".into()),
            transcript_mode: TranscriptMode::Verbatim,
            segments: vec![],
        };
        let job = store.finish_asr_job(&job.job_id, &rev, true).unwrap();
        Ok(TranscribeOutcome { job, revision: Some(rev), set_as_current: true, adapter: serde_json::Value::Null, reused_existing: false })
    });
    let summary_job = report.summary.unwrap();
    assert_eq!(summary_job.status, JobStatus::Failed);
    assert!(summary_job.error.as_deref().unwrap().contains("要約できる発話がありません"));
    assert!(state.store.lock().unwrap().list_summaries(&sid).unwrap().is_empty());
}

#[test]
fn recover_interrupted_jobs_marks_queued_and_running_as_failed() {
    let (_dir, state) = state();
    let sid = saved_session(&state);
    let store = state.store.lock().unwrap();
    let j_queued = store.enqueue_job("k-queued", &sid, JobKind::Asr, None, ExecutionTarget::Local).unwrap();
    let j_running = store.enqueue_job("k-running", &sid, JobKind::Summarize, None, ExecutionTarget::Local).unwrap();
    store.update_job_status(&j_running.job_id, JobStatus::Running, None, None).unwrap();
    let j_done = store.enqueue_job("k-done", &sid, JobKind::Embed, None, ExecutionTarget::Local).unwrap();
    store.update_job_status(&j_done.job_id, JobStatus::Succeeded, None, None).unwrap();

    assert_eq!(store.recover_interrupted_jobs().unwrap(), 2);
    assert_eq!(store.get_job(&j_queued.job_id).unwrap().status, JobStatus::Failed);
    assert_eq!(store.get_job(&j_running.job_id).unwrap().status, JobStatus::Failed);
    assert!(store.get_job(&j_running.job_id).unwrap().error.is_some());
    assert_eq!(store.get_job(&j_done.job_id).unwrap().status, JobStatus::Succeeded);
}

#[test]
fn split_pcm16_wav_slices_chunks_long_wav_and_skips_short_wav() {
    let short = crate::audio_capture::encode_wav_pcm16(&vec![0i16; 16_000 * 20], 16_000, 1);
    assert!(crate::commands::split_pcm16_wav_slices(&short, 0, 30_000).is_none());

    let long = crate::audio_capture::encode_wav_pcm16(&vec![123i16; 16_000 * 75], 16_000, 1);
    let slices = crate::commands::split_pcm16_wav_slices(&long, 1_000, 30_000).unwrap();
    assert_eq!(slices.len(), 3);
    assert_eq!((slices[0].1, slices[0].2), (1_000, 30_000));
    assert_eq!((slices[1].1, slices[1].2), (31_000, 30_000));
    assert_eq!((slices[2].1, slices[2].2), (61_000, 15_000));
    for (wav, _, _) in &slices {
        assert!(crate::audio_capture::parse_pcm_wav(wav).is_some());
    }
}

#[test]
fn job_error_history_persists_across_retry_and_success() {
    let (_dir, state) = state();
    let sid = saved_session(&state);
    let store = state.store.lock().unwrap();
    let job = store
        .enqueue_job("k-history", &sid, JobKind::Asr, None, ExecutionTarget::Local)
        .unwrap();
    store
        .update_job_status(&job.job_id, JobStatus::Running, None, None)
        .unwrap();
    let failed = store
        .update_job_status(&job.job_id, JobStatus::Failed, None, Some("first timeout"))
        .unwrap();
    assert_eq!(failed.error_history.len(), 1);
    assert_eq!(failed.error_history[0].attempt, 1);
    assert_eq!(failed.error_history[0].error, "first timeout");

    store
        .update_job_status(&job.job_id, JobStatus::Running, None, None)
        .unwrap();
    let succeeded = store
        .update_job_status(&job.job_id, JobStatus::Succeeded, Some("rev-1"), None)
        .unwrap();
    assert!(succeeded.error.is_none());
    assert_eq!(succeeded.attempts, 2);
    assert_eq!(succeeded.error_history.len(), 1);
    assert_eq!(succeeded.error_history[0].error, "first timeout");
}

#[test]
fn asr_checkpoint_saves_restores_and_cleans_up() {
    let (_dir, state) = state();
    let mut cp = state.load_asr_checkpoint("job-1", "key-1", 4);
    assert!(cp.completed.is_empty());
    cp.completed.insert(
        0,
        vec![Segment {
            segment_id: "s1".into(),
            start_ms: 0,
            end_ms: 1000,
            speaker_id: None,
            speaker_kind: "unknown".into(),
            language: Some("ja".into()),
            verbatim: "テスト".into(),
            clean: None,
            edited: None,
            words: vec![],
        }],
    );
    state.save_asr_checkpoint(&cp);

    let restored = state.load_asr_checkpoint("job-1", "key-1", 4);
    assert_eq!(restored.completed.len(), 1);
    assert_eq!(restored.completed[&0][0].verbatim, "テスト");

    // Different idempotency key or total units must not reuse stale checkpoint.
    assert!(state.load_asr_checkpoint("job-1", "key-2", 4).completed.is_empty());
    assert!(state.load_asr_checkpoint("job-1", "key-1", 5).completed.is_empty());

    state.remove_asr_checkpoint("job-1");
    assert!(state.load_asr_checkpoint("job-1", "key-1", 4).completed.is_empty());
}

#[test]
fn legacy_recording_only_settings_default_transcription_toggles_off() {
    let (_dir, state) = state();
    let store = state.store.lock().unwrap();
    let legacy = serde_json::json!({
        "ai_profile": "recording_only"
    });
    store.set_setting_raw("app", &legacy).unwrap();
    let loaded = crate::settings::load_app_settings(&store).unwrap();
    assert!(!loaded.live_transcription_enabled);
    assert!(!loaded.auto_transcribe_after_recording);
    assert!(!loaded.auto_transcribe_on_import);
}
