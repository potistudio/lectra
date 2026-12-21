use crate::commands::{blocking, AppState};
use crate::worker_bridge::{WorkerBridge, WorkerConfig};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::json;
use tauri::AppHandle;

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
    blocking(app, move |s| {
        let folder = s.models.model_dir(&id);
        let cancel = folder.join("cancel");
        if cancel.exists() {
            std::fs::remove_file(&cancel).map_err(|e| e.to_string())?;
        }
        let lang = s.get_app_settings().map(|x| x.language).unwrap_or_default();
        let locale = if lang == "en" { "en" } else { "ja" };
        crate::python_runtime::ensure_moonshine_localized(&s.app_dir, locale)?;
        let mut bridge = worker(&s.app_dir, true);
        let timeout = std::time::Duration::from_millis(bridge.config().request_timeout_ms);
        let result = bridge.call_with_events(
            "install",
            json!({"folder":folder, "size":size}),
            timeout,
            &mut |v| {
                if let Some(value) = v.as_f64() {
                    let _ = progress.send(value);
                }
            },
        );
        if cancel.exists() {
            std::fs::remove_file(cancel).map_err(|e| e.to_string())?;
            if result.is_err() {
                return Err("cancelled".into());
            }
        }
        result.map(|_| ()).map_err(|e| e.to_string())
    })
    .await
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
                std::fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
                std::fs::write(folder.join("cancel"), []).map_err(|e| e.to_string())?;
            }
            "delete" => delete_files(&folder).map_err(|e| e.to_string())?,
            "verify" | "test" => {
                let mut bridge = worker(&s.app_dir, false);
                if action == "verify" {
                    bridge.call("verify", json!({"folder":folder,"size":size}))
                } else {
                    bridge.call(
                        "decode",
                        json!({"folder":folder,"size":size,"start":0,"commit":true,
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

pub(crate) struct Stream {
    id: String,
    cursor: Option<(u64, u64)>,
    bridge: WorkerBridge,
}

impl Stream {
    pub fn new(id: &str, app_dir: &std::path::Path) -> Self {
        Self {
            id: id.to_owned(),
            cursor: None,
            bridge: worker(app_dir, false),
        }
    }

    pub fn decode(
        &mut self,
        state: &AppState,
        audio: &crate::audio_capture::LiveAudioWindow,
    ) -> Result<String, String> {
        let offset = match self.cursor {
            Some((start, end)) if start == audio.start_frame => (end - start) as usize,
            _ => 0,
        };
        let bytes: Vec<u8> = audio.samples[offset..]
            .iter()
            .flat_map(|v| v.to_le_bytes())
            .collect();
        let result = self
            .bridge
            .call(
                "decode",
                json!({
                    "folder":state.models.model_dir(&self.id), "size":size(&self.id),
                    "start":audio.start_frame, "commit":audio.commit, "pcm":STANDARD.encode(bytes)
                }),
            )
            .map_err(|e| e.to_string())?;
        self.cursor = Some((audio.start_frame, audio.end_frame));
        result
            .as_str()
            .map(String::from)
            .ok_or_else(|| "invalid Moonshine response".into())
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
            for start in [0, 32000] {
                for commit in [false, true] {
                    let result = bridge
                        .call(
                            "decode",
                            json!({
                                "folder": root.join(size), "size": size, "start": start,
                                "commit": commit, "pcm": STANDARD.encode(vec![0u8; 32000])
                            }),
                        )
                        .unwrap();
                    assert_eq!(result, "");
                }
            }
        }
    }
}
