use crate::commands::{blocking, AppState};
use crate::worker_bridge::{find_uv, WorkerBridge, WorkerConfig};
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

fn worker(download: bool) -> WorkerBridge {
    let mut args = vec![
        "run",
        "--quiet",
        "--no-project",
        "--python",
        "3.12",
        "--with",
        "moonshine-voice==0.1.6",
    ];
    if !download {
        args.extend(["--offline", "--no-python-downloads"]);
    }
    args.extend([
        "python",
        "-I",
        "-X",
        "utf8",
        "-c",
        include_str!("moonshine.py"),
    ]);
    WorkerBridge::new(WorkerConfig {
        program: find_uv(),
        args: args.into_iter().map(String::from).collect(),
        cwd: None,
        env: vec![],
        request_timeout_ms: if download { 600_000 } else { 30_000 },
        max_restarts: 1,
    })
}

impl AppState {
    pub(crate) fn moonshine_ready(&self, id: &str) -> bool {
        let dir = self.models.model_dir(id);
        [
            "ready",
            "adapter.ort",
            "cross_kv.ort",
            "decoder_kv.ort",
            "encoder.ort",
            "frontend.model.ort",
            "frontend.weights.ort",
            "streaming_config.json",
            "tokenizer.bin",
        ]
        .iter()
        .all(|name| dir.join(name).is_file())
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
pub(crate) async fn download_moonshine(app: AppHandle, id: String) -> Result<(), String> {
    let size = size(&id).ok_or("unknown Moonshine model")?;
    blocking(app, move |s| {
        worker(true)
            .call(
                "install",
                json!({"folder":s.models.model_dir(&id), "size":size}),
            )
            .map_err(|e| e.to_string())?;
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
    pub fn new(id: &str) -> Self {
        Self {
            id: id.to_owned(),
            cursor: None,
            bridge: worker(false),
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
    fn only_live_japanese_models_use_moonshine() {
        assert_eq!(size("moonshine-tiny-ja"), Some("tiny"));
        assert_eq!(size("moonshine-small-ja"), Some("small"));
        assert_eq!(size("cohere-transcribe-2.0-nano"), None);
        assert_eq!(size("../moonshine-small-ja"), None);
    }

    #[test]
    #[ignore = "requires local Moonshine model files and cached uv runtime"]
    fn offline_stream_reopens_after_commit() {
        let root = std::path::PathBuf::from(std::env::var_os("LECTRA_TEST_MOONSHINE_DIR").unwrap());
        for size in ["tiny", "small"] {
            let mut bridge = worker(false);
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
