use crate::exporter::ExportPreviewChunk;
use crate::models::{CloudTestResult, DeletedSessionItem, RetentionCleanupReport};
use std::sync::atomic::{AtomicBool, Ordering as CancelOrdering};
pub(crate) type CancelMap = Mutex<HashMap<String, Arc<AtomicBool>>>;
pub(crate) struct CancelGuard<'a>(pub Arc<AtomicBool>, &'a CancelMap, String);
impl Drop for CancelGuard<'_> {
    fn drop(&mut self) {
        lock(self.1).remove(&self.2);
    }
}
impl<'a> CancelGuard<'a> {
    pub fn start(map: &'a CancelMap, id: &str) -> Result<Self, String> {
        let mut m = lock(map);
        if m.contains_key(id) {
            return Err("already running".into());
        }
        let flag = Arc::new(AtomicBool::new(false));
        m.insert(id.into(), flag.clone());
        Ok(Self(flag, map, id.into()))
    }
    pub fn check(&self) -> Result<(), String> {
        if self.0.load(CancelOrdering::Relaxed) {
            Err("cancelled".into())
        } else {
            Ok(())
        }
    }
}
fn cancel(map: &CancelMap, id: &str) -> bool {
    lock(map).get(id).is_some_and(|f| {
        f.store(true, CancelOrdering::Relaxed);
        true
    })
}
impl AppState {
    pub(crate) fn cleanup_audio(&self) -> Result<RetentionCleanupReport, String> {
        let days = u32::try_from(self.get_app_settings()?.retention_days).map_err(err)?;
        if days == 0 {
            return Ok(Default::default());
        }
        let rec = lock(&self.recorder);
        let store = lock(&self.store);
        store
            .purge_with_cache(days, rec.active_session_id(), |id, r| {
                lock(&self.playback).remove(id);
                let dir = self.playback_cache_dir(id);
                if dir.try_exists()? {
                    for e in std::fs::read_dir(&dir)? {
                        let m = e?.metadata()?;
                        if m.is_file() {
                            r.bytes_freed += m.len();
                            r.files_removed += 1
                        }
                    }
                    std::fs::remove_dir_all(dir)?;
                }
                Ok(())
            })
            .map_err(err)
    }
    pub(crate) fn chunk(
        &self,
        id: &str,
        options: &ExportOptions,
        offset: usize,
        limit: usize,
    ) -> Result<ExportPreviewChunk, String> {
        let store = lock(&self.store);
        let session = store.get_session(id).map_err(err)?;
        let summaries = store.list_summaries(id).map_err(err)?;
        let key = serde_json::to_string(&(&session, &summaries, options)).map_err(err)?;
        let mut cache = lock(&self.preview_cache);
        if cache.as_ref().is_none_or(|c| c.0 != key) {
            let rev = session
                .current_revision_id
                .as_deref()
                .map(|r| store.get_transcript_revision(r))
                .transpose()
                .map_err(err)?;
            let p = render_export(&session, rev.as_ref(), &summaries, options);
            let mut starts = vec![0];
            for line in p.content.split_inclusive('\n') {
                starts.push(starts.last().unwrap() + line.len())
            }
            *cache = Some((key, p, starts));
        }
        let (_, p, starts) = cache.as_ref().unwrap();
        let total = starts.len() - 1;
        let start = offset.min(total);
        let end = start.saturating_add(limit.max(1)).min(total);
        Ok(ExportPreviewChunk {
            format: p.format.clone(),
            content: p.content[starts[start]..starts[end]].into(),
            warnings: p.warnings.clone(),
            suggested_filename: p.suggested_filename.clone(),
            offset_lines: start,
            returned_lines: end - start,
            total_lines: total,
            total_bytes: p.content.len(),
            has_more: end < total,
        })
    }
}

#[tauri::command]
pub async fn preview_export_chunk(
    app: AppHandle,
    session_id: String,
    options: ExportOptions,
    offset_lines: Option<usize>,
    limit_lines: Option<usize>,
) -> Result<ExportPreviewChunk, String> {
    blocking(app, move |s| {
        s.chunk(
            &session_id,
            &options,
            offset_lines.unwrap_or(0),
            limit_lines.unwrap_or(200),
        )
    })
    .await
}

#[tauri::command]
pub async fn run_audio_retention_cleanup(app: AppHandle) -> Result<RetentionCleanupReport, String> {
    blocking(app, move |s| s.cleanup_audio()).await
}

#[tauri::command]
pub async fn update_course(app: AppHandle, course_id: String, name: String) -> Result<Course, String> {
    blocking(app, move |s| {
        lock(&s.store).update_course(&course_id, &name).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn delete_course(app: AppHandle, course_id: String) -> Result<bool, String> {
    blocking(app, move |s| lock(&s.store).delete_course(&course_id).map_err(err)).await
}

#[tauri::command]
pub async fn list_deleted_sessions(app: AppHandle) -> Result<Vec<DeletedSessionItem>, String> {
    blocking(app, move |s| lock(&s.store).list_deleted_sessions().map_err(err)).await
}

#[tauri::command]
pub async fn restore_session(app: AppHandle, session_id: String) -> Result<SessionMetadata, String> {
    blocking(app, move |s| {
        lock(&s.store).restore_deleted_session(&session_id).map_err(err)
    })
    .await
}

#[tauri::command]
pub async fn empty_trash(app: AppHandle) -> Result<u64, String> {
    blocking(app, move |s| s.empty_trash()).await
}
impl AppState {
    pub(crate) fn empty_trash(&self) -> Result<u64, String> {
        let rec = lock(&self.recorder);
        let store = lock(&self.store);
        let items = store.list_deleted_sessions().map_err(err)?;
        let mut count = 0;
        for item in items {
            let id = &item.session.session_id;
            if rec.active_session_id() != Some(id.as_str()) {
                self.delete_locked(&store, id, DeleteMode::Hard)?;
                count += 1;
            }
        }
        Ok(count)
    }
}

#[tauri::command]
pub async fn cancel_chat_stream(app: AppHandle, request_id: String) -> Result<bool, String> {
    blocking(app, move |s| Ok(cancel(&s.chat_cancels, &request_id))).await
}

#[tauri::command]
pub async fn cancel_session_summary(app: AppHandle, session_id: String) -> Result<bool, String> {
    blocking(app, move |s| Ok(cancel(&s.summary_cancels, &session_id))).await
}

#[tauri::command]
pub async fn cancel_session_transcription(app: AppHandle, session_id: String) -> Result<bool, String> {
    blocking(app, move |s| Ok(cancel(&s.asr_cancels, &session_id))).await
}

#[tauri::command]
pub async fn retry_job(app: AppHandle, job_id: String) -> Result<Job, String> {
    let handle = app.clone();
    blocking(app, move |s| {
        let j = lock(&s.store).get_job(&job_id).map_err(err)?;
        if j.status != JobStatus::Failed {
            return Err("only failed jobs can be retried".into());
        }
        let session_id = j.session_id.clone();
        let notify = || {
            let _ = handle.emit(
                crate::auto_process::EVENT,
                crate::auto_process::ProcessingEvent { session_id: session_id.clone() },
            );
        };
        let notify_progress = || {
            let _ = handle.emit(
                crate::auto_process::JOB_PROGRESS_EVENT,
                crate::auto_process::ProcessingEvent { session_id: session_id.clone() },
            );
        };
        let res = match j.kind {
            JobKind::Asr => Ok(s
                .transcribe_session_with_hooks(
                    &j.session_id,
                    &s.get_app_settings()?.asr_model_id,
                    "auto",
                    &notify,
                    &notify_progress,
                )?
                .job),
            JobKind::Summarize => {
                let rev = j.input_revision_id.ok_or("missing revision")?;
                crate::auto_process::summarize(s, &j.session_id, &rev, &notify, &mut None, true)
                    .ok_or_else(|| "summary retry failed".into())
            }
            _ => Err("unsupported job kind".into()),
        };
        notify();
        res
    })
    .await
}

#[tauri::command]
pub async fn test_cloud_llm_connection(
    app: AppHandle,
    provider: String,
    model_id: String,
    base_url: Option<String>,
    locale: Option<String>,
) -> Result<CloudTestResult, String> {
    blocking(app, move |s| {
        let start = std::time::Instant::now();
        let en = locale.as_deref() == Some("en");
        let result = (|| -> Result<(), String> {
            let trimmed_base_url = base_url.as_deref().map(str::trim).filter(|v| !v.is_empty());
            if !crate::settings::CLOUD_PROVIDERS.contains(&provider.as_str())
                || (provider != "custom" && trimmed_base_url.is_some())
            {
                return Err((if en {
                    "Unsupported provider or custom endpoint"
                } else {
                    "未対応のプロバイダまたは接続先です"
                })
                .into());
            }
            if provider == "custom" {
                let url = trimmed_base_url.ok_or(if en {
                    "Base URL is required for custom endpoints"
                } else {
                    "カスタムエンドポイントの Base URL を入力してください"
                })?;
                crate::settings::validate_cloud_base_url(url, false).map_err(|_| {
                    if en {
                        "Base URL must start with http:// or https://"
                    } else {
                        "Base URL は http:// または https:// で始まる有効な URL を入力してください"
                    }
                })?;
            }
            let key = crate::secrets::get_api_key(&provider)?.ok_or(if en {
                "No saved API key"
            } else {
                "API キーが登録されていません"
            })?;
            let mut params = serde_json::json!({
                "provider": provider, "model_id": model_id, "api_key": key,
                "is_cloud_provider": true,
                "policy": SessionPolicy { cloud_ai_allowed: true, ..Default::default() }
            });
            if let Some(url) = trimmed_base_url {
                if let Some(obj) = params.as_object_mut() {
                    obj.insert("base_url".into(), serde_json::json!(url));
                }
            }
            lock(&s.worker)
                .call("test_cloud", params)
                .map_err(|e| e.to_string().replace(&key, "***"))?;
            Ok(())
        })();
        Ok(CloudTestResult {
            ok: result.is_ok(),
            provider,
            model_id,
            latency_ms: start.elapsed().as_millis() as u64,
            message: result.err().unwrap_or_else(|| {
                if en {
                    "Connected".into()
                } else {
                    "接続しました".into()
                }
            }),
        })
    })
    .await
}

#[cfg(test)]
#[test]
fn cancellation_is_scoped_and_reusable() {
    let map = CancelMap::default();
    let guard = CancelGuard::start(&map, "a").unwrap();
    assert!(!cancel(&map, "b"));
    assert!(guard.check().is_ok());
    assert!(cancel(&map, "a"));
    assert_eq!(guard.check().unwrap_err(), "cancelled");
    drop(guard);
    assert!(!cancel(&map, "a"));
    assert!(CancelGuard::start(&map, "a").is_ok());
}
