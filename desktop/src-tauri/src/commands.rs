//! Tauri command layer. All business logic lives in `impl AppState` so it is unit-testable
//! without a Tauri runtime; each `#[tauri::command]` is a thin wrapper.
//!
//! Lock discipline (deadlock + crash isolation):
//! - order is always `recorder` -> `store`; the `worker` lock is never held together with
//!   `recorder`, and the store lock is released before any (potentially slow) worker call.
//! - poisoned mutexes are recovered instead of propagating panics, so a failure in one
//!   command never bricks recording.

use crate::audio_import::{self, ImportOptions, ImportResult};
use crate::exporter::{
    default_export_filename, render_export, write_export, ExportOptions, ExportPreview,
    ExportWriteResult,
};
use crate::local_summary::extractive_summary;
use crate::model_manager::{
    self, EnvironmentPrecheck, HttpDownloader, ModelDownloader, ModelManager, ModelStatus, PrecheckInputs,
    SelfTestReport,
};
use crate::models::{
    AppSettings, AudioChunk, Course, DeleteMode, DeletionReport, ExecutionTarget, Job, JobKind,
    JobStatus, RecordingState, RevisionInfo, SearchHit, SessionMetadata, SessionMetadataPatch,
    SessionPolicy, SessionSource, Summary, TranscriptMode, TranscriptOrigin, TranscriptRevision,
};
use crate::recorder::RecordingController;
use crate::settings;
use crate::storage::LocalStore;
use crate::sync_outbox::{self, OutboxEntry};
use crate::worker_bridge::{TranscribeParams, WorkerBridge, WorkerConfig, WorkerHealth, WorkerStatus};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::State;

pub struct AppState {
    pub store: Mutex<LocalStore>,
    pub recorder: Mutex<RecordingController>,
    pub worker: Mutex<WorkerBridge>,
    /// Model catalog/downloads. Independent of `recorder`/`store` locks: a stuck or failed
    /// download can never block recording (SPEC-01 §4).
    pub models: Arc<ModelManager>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SegmentEdit {
    pub segment_id: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SummaryOutcome {
    pub summary: Summary,
    /// True when the worker/LLM was unavailable and the local extractive fallback was used.
    pub used_fallback: bool,
    pub fallback_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscribeOutcome {
    pub job: Job,
    pub revision: Option<TranscriptRevision>,
    pub set_as_current: bool,
    pub adapter: serde_json::Value,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn err<E: std::fmt::Display>(e: E) -> String {
    crate::policy::redact_log_message(&e.to_string())
}

impl AppState {
    pub fn new(store: LocalStore, worker: WorkerConfig) -> Self {
        Self::new_with_downloader(store, worker, Arc::new(HttpDownloader::default()))
    }

    /// Same as `new` with a custom model download transport (tests, mirrors).
    pub fn new_with_downloader(store: LocalStore, mut worker: WorkerConfig, downloader: Arc<dyn ModelDownloader>) -> Self {
        let mut recorder = RecordingController::default();
        let loaded = settings::load_app_settings(&store).unwrap_or_default();
        recorder.set_auto_record(loaded.auto_record_enabled);
        recorder.set_reconnect_grace_ms(loaded.reconnect_grace_ms);
        let models_dir = settings::effective_models_dir(&store, &loaded);
        // The worker discovers installed weights through LECTRA_MODELS_DIR.
        if !worker.env.iter().any(|(k, _)| k == "LECTRA_MODELS_DIR") {
            worker.env.push(("LECTRA_MODELS_DIR".into(), models_dir.to_string_lossy().into_owned()));
        }
        Self {
            store: Mutex::new(store),
            recorder: Mutex::new(recorder),
            worker: Mutex::new(WorkerBridge::new(worker)),
            models: ModelManager::new(models_dir, downloader),
        }
    }

    // ------------------------------------------------------------------ recording

    pub fn start_manual_recording(
        &self,
        title: &str,
        course_id: Option<String>,
        tags: Vec<String>,
    ) -> Result<SessionMetadata, String> {
        let mut rec = lock(&self.recorder);
        if *rec.state() != RecordingState::Idle {
            return Err(format!("cannot start: recorder is {:?}", rec.state()));
        }
        let store = lock(&self.store);
        let session = store
            .create_session(title, SessionSource::Manual, course_id, tags, RecordingState::Recording)
            .map_err(err)?;
        rec.start_manual(session.session_id.clone()).map_err(err)?;
        Ok(session)
    }

    fn active_session(rec: &RecordingController) -> Result<String, String> {
        rec.active_session_id()
            .map(str::to_string)
            .ok_or_else(|| "no active recording session".to_string())
    }

    pub fn pause_recording(&self) -> Result<RecordingState, String> {
        let mut rec = lock(&self.recorder);
        let sid = Self::active_session(&rec)?;
        rec.pause().map_err(err)?;
        let store = lock(&self.store);
        store.set_recording_state(&sid, RecordingState::Paused).map_err(err)?;
        Ok(rec.state().clone())
    }

    pub fn resume_recording(&self) -> Result<RecordingState, String> {
        let mut rec = lock(&self.recorder);
        let sid = Self::active_session(&rec)?;
        rec.resume().map_err(err)?;
        let store = lock(&self.store);
        store.set_recording_state(&sid, RecordingState::Recording).map_err(err)?;
        Ok(rec.state().clone())
    }

    /// Persist one captured (or simulated) audio chunk for the active session.
    /// Rejected while paused so that a break is never silently recorded.
    #[allow(clippy::too_many_arguments)]
    pub fn append_recording_chunk(
        &self,
        track_id: &str,
        start_ms: i64,
        end_ms: i64,
        sample_rate: i32,
        channels: i32,
        gap_before_ms: i64,
        mime_type: &str,
        ext: &str,
        bytes: &[u8],
    ) -> Result<AudioChunk, String> {
        if end_ms < start_ms || start_ms < 0 {
            return Err("chunk interval must satisfy 0 <= start_ms <= end_ms".into());
        }
        let rec = lock(&self.recorder);
        if !rec.is_capturing() {
            return Err(format!("recorder is {:?}; chunk rejected", rec.state()));
        }
        let sid = Self::active_session(&rec)?;
        let store = lock(&self.store);
        store
            .persist_audio_chunk(&sid, track_id, start_ms, end_ms, sample_rate, channels, gap_before_ms, mime_type, ext, bytes)
            .map_err(err)
    }

    pub fn stop_recording(&self) -> Result<RecordingState, String> {
        let mut rec = lock(&self.recorder);
        let sid = rec.active_session_id().map(str::to_string);
        rec.finalize().map_err(err)?;
        if let Some(sid) = sid {
            let store = lock(&self.store);
            store.set_recording_state(&sid, RecordingState::Finalized).map_err(err)?;
        }
        Ok(rec.state().clone())
    }

    pub fn recording_state(&self) -> RecordingState {
        lock(&self.recorder).state().clone()
    }

    pub fn import_audio_file(&self, path: &str, opts: &ImportOptions) -> Result<ImportResult, String> {
        let store = lock(&self.store);
        audio_import::import_audio_file(&store, std::path::Path::new(path), opts).map_err(err)
    }

    // ------------------------------------------------------------------ sessions

    pub fn update_session_policy(&self, session_id: &str, policy: SessionPolicy) -> Result<SessionMetadata, String> {
        let store = lock(&self.store);
        let session = store.update_session_policy(session_id, policy).map_err(err)?;
        // Revoking a permission stops queued transfers immediately.
        sync_outbox::cancel_disallowed_for_session(&store, session_id).map_err(err)?;
        Ok(session)
    }

    pub fn update_session_metadata(&self, session_id: &str, patch: &SessionMetadataPatch) -> Result<SessionMetadata, String> {
        lock(&self.store).update_session_metadata(session_id, patch).map_err(err)
    }

    pub fn delete_session(&self, session_id: &str, mode: DeleteMode) -> Result<DeletionReport, String> {
        let rec = lock(&self.recorder);
        if rec.active_session_id() == Some(session_id) {
            return Err("stop the recording before deleting this session".into());
        }
        let store = lock(&self.store);
        store.delete_session(session_id, mode).map_err(err)
    }

    // ------------------------------------------------------------------ transcripts

    pub fn save_manual_edit(
        &self,
        session_id: &str,
        base_revision_id: Option<&str>,
        edits: &[SegmentEdit],
    ) -> Result<TranscriptRevision, String> {
        let pairs: Vec<(String, String)> = edits.iter().map(|e| (e.segment_id.clone(), e.text.clone())).collect();
        lock(&self.store).save_manual_edit(session_id, base_revision_id, &pairs).map_err(err)
    }

    pub fn list_revisions(&self, session_id: &str) -> Result<Vec<RevisionInfo>, String> {
        lock(&self.store).list_revision_infos(session_id).map_err(err)
    }

    pub fn restore_transcript_revision(&self, session_id: &str, revision_id: &str) -> Result<(), String> {
        lock(&self.store).restore_revision(session_id, revision_id).map_err(err)
    }

    /// Transcribe every stored chunk through the isolated worker. Worker failures mark the job
    /// failed and keep the audio; they never affect the recorder.
    pub fn transcribe_session(
        &self,
        session_id: &str,
        model_id: &str,
        language: &str,
        allow_fallback: bool,
    ) -> Result<TranscribeOutcome, String> {
        let (chunks, session_dir, job, has_current) = {
            let store = lock(&self.store);
            let session = store.get_session(session_id).map_err(err)?;
            let chunks = store.list_audio_chunks(session_id).map_err(err)?;
            if chunks.is_empty() {
                return Err("session has no audio chunks".into());
            }
            let key = format!("asr:{}:{}:{}:{}", session_id, model_id, chunks.len(), chunks.last().map(|c| c.sha256.as_str()).unwrap_or(""));
            let job = store
                .enqueue_job(&key, session_id, JobKind::Asr, None, ExecutionTarget::Local)
                .map_err(err)?;
            if job.status == JobStatus::Succeeded {
                let revision = job.result_ref.as_deref().and_then(|r| store.get_transcript_revision(r).ok());
                return Ok(TranscribeOutcome { job, revision, set_as_current: false, adapter: serde_json::Value::Null });
            }
            let job = store.update_job_status(&job.job_id, JobStatus::Running, None, None).map_err(err)?;
            (chunks, store.session_dir(session_id), job, session.current_revision_id.is_some())
        };

        let mut segments = Vec::new();
        let mut adapter = serde_json::Value::Null;
        let mut runtime = None;
        let mut model_revision = None;
        let mut failure: Option<String> = None;
        {
            let mut worker = lock(&self.worker);
            for chunk in &chunks {
                let params = TranscribeParams {
                    session_id: session_id.to_string(),
                    audio_path: session_dir.join(&chunk.relative_path).to_string_lossy().into_owned(),
                    model_id: model_id.to_string(),
                    language: language.to_string(),
                    mode: "verbatim".into(),
                    chunk_offset_ms: chunk.start_ms,
                    allow_fallback,
                };
                match worker.transcribe(&params) {
                    Ok(out) => {
                        runtime = out.revision.runtime.clone();
                        model_revision = out.revision.model_revision.clone();
                        adapter = out.adapter;
                        segments.extend(out.revision.segments);
                    }
                    Err(e) => {
                        failure = Some(err(e));
                        break;
                    }
                }
            }
        }

        let store = lock(&self.store);
        if let Some(reason) = failure {
            let job = store.update_job_status(&job.job_id, JobStatus::Failed, None, Some(&reason)).map_err(err)?;
            return Ok(TranscribeOutcome { job, revision: None, set_as_current: false, adapter });
        }
        segments.sort_by_key(|s| s.start_ms);
        let revision = TranscriptRevision {
            revision_id: uuid::Uuid::new_v4().to_string(),
            session_id: session_id.to_string(),
            parent_revision_id: None,
            created_at: chrono::Utc::now().to_rfc3339(),
            origin: TranscriptOrigin::Asr,
            model_id: Some(model_id.to_string()),
            model_revision,
            runtime,
            transcript_mode: TranscriptMode::Verbatim,
            segments,
        };
        // Never replace a transcript the user is already working with (manual edits stay current).
        let set_current = !has_current;
        store.save_transcript_revision(&revision, set_current).map_err(err)?;
        let job = store
            .update_job_status(&job.job_id, JobStatus::Succeeded, Some(&revision.revision_id), None)
            .map_err(err)?;
        Ok(TranscribeOutcome { job, revision: Some(revision), set_as_current: set_current, adapter })
    }

    // ------------------------------------------------------------------ summaries

    /// Summarize the current revision locally. Tries the isolated worker when `use_worker`,
    /// and always falls back to the built-in extractive summarizer so offline use never fails.
    pub fn create_local_summary(&self, session_id: &str, template_id: &str, use_worker: bool) -> Result<SummaryOutcome, String> {
        let (revision, policy) = {
            let store = lock(&self.store);
            let session = store.get_session(session_id).map_err(err)?;
            let rev_id = session
                .current_revision_id
                .clone()
                .ok_or_else(|| "session has no transcript to summarize".to_string())?;
            (store.get_transcript_revision(&rev_id).map_err(err)?, session.policy)
        };

        let mut fallback_reason = None;
        let mut summary = None;
        if use_worker {
            let attempt = lock(&self.worker).summarize(&revision, template_id, &policy, false);
            match attempt {
                Ok(s) => {
                    let store = lock(&self.store);
                    match store.verify_summary_citations(&s) {
                        Ok(()) => summary = Some(s),
                        Err(e) => fallback_reason = Some(format!("worker summary rejected: {}", err(e))),
                    }
                }
                Err(e) => fallback_reason = Some(err(e)),
            }
        } else {
            fallback_reason = Some("worker not requested".into());
        }
        let used_fallback = summary.is_none();
        let summary = summary.unwrap_or_else(|| extractive_summary(&revision, template_id));

        let store = lock(&self.store);
        store.verify_summary_citations(&summary).map_err(err)?;
        store.save_summary(&summary).map_err(err)?;
        Ok(SummaryOutcome { summary, used_fallback, fallback_reason: if used_fallback { fallback_reason } else { None } })
    }

    // ------------------------------------------------------------------ export

    fn render_for_session(store: &LocalStore, session_id: &str, options: &ExportOptions) -> Result<(SessionMetadata, ExportPreview), String> {
        let session = store.get_session(session_id).map_err(err)?;
        let rev = match session.current_revision_id.as_deref() {
            Some(rev_id) => Some(store.get_transcript_revision(rev_id).map_err(err)?),
            None => None,
        };
        let summaries = store.list_summaries(session_id).map_err(err)?;
        let preview = render_export(&session, rev.as_ref(), &summaries, options);
        Ok((session, preview))
    }

    pub fn preview_export(&self, session_id: &str, options: &ExportOptions) -> Result<ExportPreview, String> {
        let store = lock(&self.store);
        Ok(Self::render_for_session(&store, session_id, options)?.1)
    }

    /// Write the export using the exact same renderer as the preview. Existing files are never
    /// overwritten unless `allow_overwrite` is true (explicit user confirmation).
    pub fn write_export_file(
        &self,
        session_id: &str,
        options: &ExportOptions,
        dest_path: Option<&str>,
        allow_overwrite: bool,
    ) -> Result<ExportWriteResult, String> {
        let store = lock(&self.store);
        let (session, preview) = Self::render_for_session(&store, session_id, options)?;
        let dest = match dest_path {
            Some(p) if !p.trim().is_empty() => PathBuf::from(p),
            _ => store.data_dir().join("exports").join(default_export_filename(&session, &options.format)),
        };
        let protected = store.data_dir().join("recordings");
        write_export(&preview, &dest, allow_overwrite, Some(&protected)).map_err(err)
    }

    // ------------------------------------------------------------------ settings

    pub fn get_app_settings(&self) -> Result<AppSettings, String> {
        settings::load_app_settings(&lock(&self.store)).map_err(err)
    }

    pub fn save_app_settings(&self, new_settings: &AppSettings) -> Result<AppSettings, String> {
        let mut rec = lock(&self.recorder);
        let store = lock(&self.store);
        let saved = settings::save_app_settings(&store, new_settings).map_err(err)?;
        rec.set_auto_record(saved.auto_record_enabled);
        rec.set_reconnect_grace_ms(saved.reconnect_grace_ms);
        Ok(saved)
    }

    // ------------------------------------------------------------------ worker

    pub fn worker_status(&self) -> WorkerStatus {
        lock(&self.worker).status()
    }

    pub fn worker_health(&self) -> Result<WorkerHealth, String> {
        lock(&self.worker).health().map_err(err)
    }

    pub fn worker_reset(&self) -> WorkerStatus {
        let mut w = lock(&self.worker);
        w.reset();
        w.status()
    }

    // ------------------------------------------------------------------ onboarding / models

    fn data_dir(&self) -> PathBuf {
        lock(&self.store).data_dir().to_path_buf()
    }

    pub fn environment_precheck(&self, check_ollama: bool) -> EnvironmentPrecheck {
        let zoom_sdk_available = lock(&self.recorder).sdk_available();
        let data_dir = self.data_dir();
        let worker = lock(&self.worker).call("health", serde_json::json!({})).map_err(err);
        model_manager::run_environment_precheck(PrecheckInputs {
            data_dir: &data_dir,
            models: &self.models,
            worker,
            zoom_sdk_available,
            check_ollama,
        })
    }

    pub fn list_models(&self) -> Vec<ModelStatus> {
        self.models.list()
    }

    pub fn start_model_download(&self, model_id: &str, source_url: Option<&str>, expected_sha256: Option<&str>) -> Result<ModelStatus, String> {
        self.models.start_download(model_id, source_url, expected_sha256).map_err(err)
    }

    pub fn model_status(&self, model_id: &str) -> Result<ModelStatus, String> {
        self.models.status(model_id)
    }

    pub fn cancel_model_download(&self, model_id: &str) -> Result<ModelStatus, String> {
        self.models.cancel(model_id)
    }

    pub fn verify_model(&self, model_id: &str) -> Result<ModelStatus, String> {
        self.models.verify(model_id).map_err(err)
    }

    pub fn delete_model(&self, model_id: &str) -> Result<ModelStatus, String> {
        self.models.delete(model_id).map_err(err)
    }

    /// Short synthetic-audio self-test in `<data_dir>/tmp`; never creates or modifies sessions.
    pub fn run_model_self_test(&self, model_id: &str) -> Result<SelfTestReport, String> {
        let status = self.models.status(model_id)?;
        let scratch_root = self.data_dir().join("tmp");
        let mut worker = lock(&self.worker);
        Ok(model_manager::run_short_audio_self_test(&self.models, &status, &scratch_root, &mut worker))
    }

    pub fn complete_onboarding(&self) -> Result<AppSettings, String> {
        settings::complete_onboarding(&lock(&self.store)).map_err(err)
    }
}

// ====================================================================== Tauri commands

#[tauri::command]
pub fn list_sessions(state: State<'_, AppState>) -> Result<Vec<SessionMetadata>, String> {
    lock(&state.store).list_sessions().map_err(err)
}

#[tauri::command]
pub fn list_courses(state: State<'_, AppState>) -> Result<Vec<Course>, String> {
    lock(&state.store).list_courses().map_err(err)
}

#[tauri::command]
pub fn create_course(state: State<'_, AppState>, name: String, code: Option<String>, tags: Vec<String>) -> Result<Course, String> {
    lock(&state.store).create_course(&name, code.as_deref(), tags).map_err(err)
}

#[tauri::command]
pub fn start_manual_recording(state: State<'_, AppState>, title: String, course_id: Option<String>, tags: Vec<String>) -> Result<SessionMetadata, String> {
    state.start_manual_recording(&title, course_id, tags)
}

#[tauri::command]
pub fn pause_recording(state: State<'_, AppState>) -> Result<RecordingState, String> {
    state.pause_recording()
}

#[tauri::command]
pub fn resume_recording(state: State<'_, AppState>) -> Result<RecordingState, String> {
    state.resume_recording()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn append_recording_chunk(
    state: State<'_, AppState>,
    track_id: String,
    start_ms: i64,
    end_ms: i64,
    sample_rate: i32,
    channels: i32,
    gap_before_ms: Option<i64>,
    mime_type: Option<String>,
    ext: Option<String>,
    bytes: Vec<u8>,
) -> Result<AudioChunk, String> {
    state.append_recording_chunk(
        &track_id,
        start_ms,
        end_ms,
        sample_rate,
        channels,
        gap_before_ms.unwrap_or(0),
        mime_type.as_deref().unwrap_or("audio/wav"),
        ext.as_deref().unwrap_or("wav"),
        &bytes,
    )
}

#[tauri::command]
pub fn stop_recording(state: State<'_, AppState>) -> Result<RecordingState, String> {
    state.stop_recording()
}

#[tauri::command]
pub fn get_recording_state(state: State<'_, AppState>) -> Result<RecordingState, String> {
    Ok(state.recording_state())
}

#[tauri::command]
pub fn import_audio_file(state: State<'_, AppState>, path: String, options: Option<ImportOptions>) -> Result<ImportResult, String> {
    state.import_audio_file(&path, &options.unwrap_or_default())
}

#[tauri::command]
pub fn update_session_policy(state: State<'_, AppState>, session_id: String, policy: SessionPolicy) -> Result<SessionMetadata, String> {
    state.update_session_policy(&session_id, policy)
}

#[tauri::command]
pub fn update_session_metadata(state: State<'_, AppState>, session_id: String, patch: SessionMetadataPatch) -> Result<SessionMetadata, String> {
    state.update_session_metadata(&session_id, &patch)
}

#[tauri::command]
pub fn delete_session(state: State<'_, AppState>, session_id: String, mode: DeleteMode) -> Result<DeletionReport, String> {
    state.delete_session(&session_id, mode)
}

#[tauri::command]
pub fn get_transcript_revision(state: State<'_, AppState>, revision_id: String) -> Result<TranscriptRevision, String> {
    lock(&state.store).get_transcript_revision(&revision_id).map_err(err)
}

#[tauri::command]
pub fn list_revisions(state: State<'_, AppState>, session_id: String) -> Result<Vec<RevisionInfo>, String> {
    state.list_revisions(&session_id)
}

#[tauri::command]
pub fn save_manual_edit(state: State<'_, AppState>, session_id: String, base_revision_id: Option<String>, edits: Vec<SegmentEdit>) -> Result<TranscriptRevision, String> {
    state.save_manual_edit(&session_id, base_revision_id.as_deref(), &edits)
}

#[tauri::command]
pub fn restore_transcript_revision(state: State<'_, AppState>, session_id: String, revision_id: String) -> Result<(), String> {
    state.restore_transcript_revision(&session_id, &revision_id)
}

#[tauri::command]
pub fn transcribe_session(state: State<'_, AppState>, session_id: String, model_id: Option<String>, language: Option<String>, allow_fallback: Option<bool>) -> Result<TranscribeOutcome, String> {
    let default_model = state.get_app_settings().map(|s| s.asr_model_id).unwrap_or_else(|_| "cohere-transcribe-2.0".into());
    state.transcribe_session(
        &session_id,
        model_id.as_deref().unwrap_or(&default_model),
        language.as_deref().unwrap_or("auto"),
        allow_fallback.unwrap_or(false),
    )
}

#[tauri::command]
pub fn list_summaries(state: State<'_, AppState>, session_id: String) -> Result<Vec<Summary>, String> {
    lock(&state.store).list_summaries(&session_id).map_err(err)
}

#[tauri::command]
pub fn create_local_summary(state: State<'_, AppState>, session_id: String, template_id: Option<String>, use_worker: Option<bool>) -> Result<SummaryOutcome, String> {
    state.create_local_summary(&session_id, template_id.as_deref().unwrap_or("lecture_summary"), use_worker.unwrap_or(true))
}

#[tauri::command]
pub fn search_fulltext(state: State<'_, AppState>, query: String, limit: Option<usize>) -> Result<Vec<SearchHit>, String> {
    lock(&state.store).search_fulltext(&query, limit.unwrap_or(20)).map_err(err)
}

#[tauri::command]
pub fn list_jobs(state: State<'_, AppState>) -> Result<Vec<Job>, String> {
    lock(&state.store).list_jobs().map_err(err)
}

#[tauri::command]
pub fn enqueue_local_job(state: State<'_, AppState>, idempotency_key: String, session_id: String, kind: JobKind, input_revision_id: Option<String>) -> Result<Job, String> {
    lock(&state.store)
        .enqueue_job(&idempotency_key, &session_id, kind, input_revision_id, ExecutionTarget::Local)
        .map_err(err)
}

#[tauri::command]
pub fn preview_export(state: State<'_, AppState>, session_id: String, options: ExportOptions) -> Result<ExportPreview, String> {
    state.preview_export(&session_id, &options)
}

#[tauri::command]
pub fn write_export_file(state: State<'_, AppState>, session_id: String, options: ExportOptions, dest_path: Option<String>, allow_overwrite: Option<bool>) -> Result<ExportWriteResult, String> {
    state.write_export_file(&session_id, &options, dest_path.as_deref(), allow_overwrite.unwrap_or(false))
}

#[tauri::command]
pub fn get_app_settings(state: State<'_, AppState>) -> Result<AppSettings, String> {
    state.get_app_settings()
}

#[tauri::command]
pub fn save_app_settings(state: State<'_, AppState>, settings: AppSettings) -> Result<AppSettings, String> {
    state.save_app_settings(&settings)
}

#[tauri::command]
pub fn list_sync_outbox(state: State<'_, AppState>, session_id: Option<String>) -> Result<Vec<OutboxEntry>, String> {
    sync_outbox::list_entries(&lock(&state.store), session_id.as_deref()).map_err(err)
}

#[tauri::command]
pub fn resolve_sync_conflict(state: State<'_, AppState>, outbox_id: String, resolution: sync_outbox::ConflictResolution) -> Result<OutboxEntry, String> {
    sync_outbox::resolve_conflict(&lock(&state.store), &outbox_id, resolution).map_err(err)
}

#[tauri::command]
pub fn switch_sync_owner(state: State<'_, AppState>, binding_id: String, owner: sync_outbox::SyncOwner) -> Result<sync_outbox::OwnerSwitchReport, String> {
    sync_outbox::switch_sync_owner(&lock(&state.store), &binding_id, owner).map_err(err)
}

#[tauri::command]
pub fn evaluate_server_capabilities(capabilities: sync_outbox::ServerCapabilities, requested_features: Vec<String>) -> sync_outbox::CapabilityCheck {
    let refs: Vec<&str> = requested_features.iter().map(String::as_str).collect();
    sync_outbox::evaluate_capabilities(&capabilities, &refs)
}

#[tauri::command]
pub fn worker_status(state: State<'_, AppState>) -> WorkerStatus {
    state.worker_status()
}

#[tauri::command]
pub fn worker_health(state: State<'_, AppState>) -> Result<WorkerHealth, String> {
    state.worker_health()
}

#[tauri::command]
pub fn worker_reset(state: State<'_, AppState>) -> WorkerStatus {
    state.worker_reset()
}

// ---------------------------------------------------------------- onboarding / model manager
// Potentially slow commands are `async` so they run off the main (UI) thread.

#[tauri::command]
pub async fn get_environment_precheck(state: State<'_, AppState>) -> Result<EnvironmentPrecheck, String> {
    Ok(state.environment_precheck(true))
}

#[tauri::command]
pub fn list_models(state: State<'_, AppState>) -> Vec<ModelStatus> {
    state.list_models()
}

#[tauri::command]
pub fn start_model_download(state: State<'_, AppState>, model_id: String, source_url: Option<String>, expected_sha256: Option<String>) -> Result<ModelStatus, String> {
    state.start_model_download(&model_id, source_url.as_deref(), expected_sha256.as_deref())
}

#[tauri::command]
pub fn get_model_download_status(state: State<'_, AppState>, model_id: String) -> Result<ModelStatus, String> {
    state.model_status(&model_id)
}

#[tauri::command]
pub async fn cancel_model_download(state: State<'_, AppState>, model_id: String) -> Result<ModelStatus, String> {
    state.cancel_model_download(&model_id)
}

#[tauri::command]
pub async fn verify_model(state: State<'_, AppState>, model_id: String) -> Result<ModelStatus, String> {
    state.verify_model(&model_id)
}

#[tauri::command]
pub async fn delete_model(state: State<'_, AppState>, model_id: String) -> Result<ModelStatus, String> {
    state.delete_model(&model_id)
}

#[tauri::command]
pub async fn run_model_self_test(state: State<'_, AppState>, model_id: String) -> Result<SelfTestReport, String> {
    state.run_model_self_test(&model_id)
}

#[tauri::command]
pub fn complete_onboarding(state: State<'_, AppState>) -> Result<AppSettings, String> {
    state.complete_onboarding()
}
