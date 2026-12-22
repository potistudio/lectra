use crate::commands::{blocking, lock, AppState};
use crate::worker_bridge::{WorkerBridge, WorkerConfig};
use base64::{engine::general_purpose::STANDARD, Engine};
use crate::audio_capture::TARGET_SAMPLE_RATE;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use tauri::AppHandle;

/// Cancel flags of the running downloads, by model id.
static ACTIVE: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = LazyLock::new(Default::default);

pub fn size(id: &str) -> Option<&'static str> {
    match id {
        "moonshine-tiny-ja" => Some("tiny"),
        "moonshine-small-ja" => Some("small"),
        _ => None,
    }
}

fn worker(app_dir: &std::path::Path, download: bool) -> WorkerBridge {
    WorkerBridge::new(WorkerConfig {
        program: crate::python_runtime::python(app_dir, true).to_string_lossy().into_owned(),
        args: ["-I", "-X", "utf8", "-c", include_str!("moonshine.py")]
            .into_iter().map(String::from).collect(),
        cwd: None,
        env: vec![],
        request_timeout_ms: if download { 600_000 } else { 30_000 },
        max_restarts: 1,
    })
}

const FILES: &[&str] = &[
    "ready",
    "adapter.ort",
    "cross_kv.ort",
    "decoder_kv.ort",
    "encoder.ort",
    "frontend.model.ort",
    "frontend.weights.ort",
    "streaming_config.json",
    "tokenizer.bin",
];

fn delete_files(folder: &std::path::Path) -> std::io::Result<()> {
    if folder.is_symlink()
        || folder.canonicalize()?
            != folder
                .parent()
                .unwrap()
                .canonicalize()?
                .join(folder.file_name().unwrap())
    {
        return Err(std::io::Error::other(
            "Moonshine directory outside model root",
        ));
    }
    for name in FILES {
        let path = folder.join(name);
        if path.is_file() {
            std::fs::remove_file(path)?;
        }
    }
    Ok(())
}

impl AppState {
    pub(crate) fn moonshine_ready(&self, id: &str) -> bool {
        let dir = self.models.model_dir(id);
        crate::python_runtime::moonshine_installed(&self.app_dir)
            && FILES.iter().all(|name| dir.join(name).is_file())
    }
}

#[tauri::command]
pub(crate) async fn moonshine_models(app: AppHandle) -> Result<Vec<String>, String> {
    blocking(app, |s| {
        Ok(["moonshine-tiny-ja", "moonshine-small-ja"]
            .into_iter()
            .filter(|id| s.moonshine_ready(id))
            .map(String::from)
            .collect())
    })
    .await
}

#[tauri::command]
pub(crate) async fn download_moonshine(
    app: AppHandle,
    id: String,
    progress: tauri::ipc::Channel<f64>,
) -> Result<(), String> {
    let size = size(&id).ok_or("unknown Moonshine model")?;
    let cancel = {
        let mut active = lock(&ACTIVE);
        if active.contains_key(&id) {
            return Err("This model is already being downloaded".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        active.insert(id.clone(), cancel.clone());
        cancel
    };
    let model = id.clone();
    let result = blocking(app, move |s| {
        let folder = s.models.model_dir(&model);
        let locale = s.get_app_settings()?.language;
        crate::python_runtime::ensure_moonshine_localized(&s.app_dir, &cancel, &locale)?;
        let mut bridge = worker(&s.app_dir, true);
        let timeout = std::time::Duration::from_millis(bridge.config().request_timeout_ms);
        let mut call = |method: &str, params: serde_json::Value| {
            bridge.call_until_cancelled(method, params, timeout, &mut |v| {
                if let Some(value) = v.as_f64() {
                    let _ = progress.send(value);
                }
            }, &cancel)
        };
        // Only the runtime was missing: keep model files that are complete and intact.
        if FILES.iter().all(|name| folder.join(name).is_file())
            && call("verify", json!({"folder":folder, "size":size})).is_ok()
        {
            return Ok(());
        }
        let parent = folder.parent().ok_or("invalid model folder")?;
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        // Owned here so that it is removed even when cancelling kills the worker.
        let temp = tempfile::tempdir_in(parent).map_err(|e| e.to_string())?;
        let result = call("install", json!({"folder":folder, "size":size, "temp":temp.path()}));
        if result.is_err() && cancel.load(Ordering::Relaxed) {
            return Err("cancelled".into());
        }
        result.map(|_| ()).map_err(|e| e.to_string())
    })
    .await;
    lock(&ACTIVE).remove(&id);
    result
}

#[tauri::command]
pub(crate) async fn manage_moonshine(
    app: AppHandle,
    id: String,
    action: String,
) -> Result<(), String> {
    let size = size(&id).ok_or("unknown Moonshine model")?;
    blocking(app, move |s| {
        let folder = s.models.model_dir(&id);
        match action.as_str() {
            "cancel" => {
                if let Some(cancel) = lock(&ACTIVE).get(&id) {
                    cancel.store(true, Ordering::Relaxed);
                }
            }
            "delete" => delete_files(&folder).map_err(|e| e.to_string())?,
            "verify" | "test" => {
                let mut bridge = worker(&s.app_dir, false);
                if action == "verify" {
                    bridge.call("verify", json!({"folder":folder,"size":size}))
                } else {
                    bridge.call(
                        "decode",
                        json!({"folder":folder,"size":size,"reset":true,"finish":true,
                        "pcm":STANDARD.encode(vec![0u8;32000])}),
                    )
                }
                .map_err(|e| e.to_string())?;
            }
            _ => return Err("unknown Moonshine action".into()),
        }
        Ok(())
    })
    .await
}

/// One Moonshine line: complete lines are final; an incomplete one is still being decoded.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Line {
    pub id: u64,
    pub start_ms: i64,
    pub text: String,
    pub complete: bool,
}

#[derive(Deserialize)]
struct WireLine {
    id: u64,
    start: f64,
    text: String,
    complete: bool,
}

#[derive(Deserialize)]
struct WireResult {
    fresh: bool,
    lines: Vec<WireLine>,
}

/// A continuous Moonshine stream over the recording timeline. Audio is appended as it arrives;
/// the stream is only reopened after `finish` or when the timeline has a gap.
pub(crate) struct Stream {
    id: String,
    bridge: WorkerBridge,
    /// Recording frame of the open stream's first sample, and the frame fed up to.
    open: Option<(u64, u64)>,
}

impl Stream {
    pub fn new(id: &str, app_dir: &std::path::Path) -> Self {
        Self {
            id: id.to_owned(),
            bridge: worker(app_dir, false),
            open: None,
        }
    }

    pub fn is_open(&self) -> bool {
        self.open.is_some()
    }

    /// Append `samples` starting at recording frame `start_frame`. With `finish`, flush the
    /// remaining speech as complete lines and close the stream.
    pub fn feed(
        &mut self,
        state: &AppState,
        start_frame: u64,
        samples: &[i16],
        finish: bool,
    ) -> Result<Vec<Line>, String> {
        let reset = !matches!(self.open, Some((_, fed)) if fed == start_frame);
        let bytes: Vec<u8> = samples.iter().flat_map(|v| v.to_le_bytes()).collect();
        let value = self
            .bridge
            .call(
                "decode",
                json!({
                    "folder": state.models.model_dir(&self.id), "size": size(&self.id),
                    "reset": reset, "finish": finish, "pcm": STANDARD.encode(bytes)
                }),
            )
            .map_err(|e| e.to_string())?;
        let result: WireResult =
            serde_json::from_value(value).map_err(|_| "invalid Moonshine response".to_string())?;
        // A fresh stream (requested, or after a worker restart) starts at this chunk.
        let base = match self.open {
            Some((base, _)) if !result.fresh => base,
            _ => start_frame,
        };
        let end_frame = start_frame + samples.len() as u64;
        self.open = (!finish).then_some((base, end_frame));
        let base_ms = (base * 1000 / u64::from(TARGET_SAMPLE_RATE)) as i64;
        Ok(result
            .lines
            .into_iter()
            .map(|line| Line {
                id: line.id,
                start_ms: base_ms + (line.start.max(0.0) * 1000.0).round() as i64,
                text: line.text,
                complete: line.complete,
            })
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deletion_preserves_unrelated_files() {
        let folder = tempfile::tempdir().unwrap();
        for name in FILES {
            std::fs::write(folder.path().join(name), []).unwrap();
        }
        let other = folder.path().join("notes.txt");
        std::fs::write(&other, "keep").unwrap();
        delete_files(folder.path()).unwrap();
        assert!(FILES.iter().all(|name| !folder.path().join(name).exists()));
        assert_eq!(std::fs::read_to_string(other).unwrap(), "keep");
    }

    #[test]
    fn only_live_japanese_models_use_moonshine() {
        assert_eq!(size("moonshine-tiny-ja"), Some("tiny"));
        assert_eq!(size("moonshine-small-ja"), Some("small"));
        assert_eq!(size("cohere-transcribe-2.0-nano"), None);
        assert_eq!(size("../moonshine-small-ja"), None);
    }

    #[test]
    #[ignore = "requires local Moonshine model files and installed Lectra runtime"]
    fn offline_stream_reopens_after_commit() {
        let root = std::path::PathBuf::from(std::env::var_os("LECTRA_TEST_MOONSHINE_DIR").unwrap());
        for size in ["tiny", "small"] {
            let app_dir = std::path::PathBuf::from(std::env::var_os("LECTRA_DATA_DIR").unwrap());
            let mut bridge = worker(&app_dir, false);
            for _ in 0..2 {
                for (reset, finish) in [(true, false), (false, true)] {
                    let result = bridge
                        .call(
                            "decode",
                            json!({
                                "folder": root.join(size), "size": size, "reset": reset,
                                "finish": finish, "pcm": STANDARD.encode(vec![0u8; 32000])
                            }),
                        )
                        .unwrap();
                    assert_eq!(result["lines"], json!([]));
                }
            }
        }
    }
}
