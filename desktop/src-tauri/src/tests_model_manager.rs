//! Model manager, environment precheck, self-test and onboarding tests. No network beyond
//! 127.0.0.1 mock servers; no server/ dependency.

use crate::commands::AppState;
use crate::model_manager::*;
use crate::models::{AppSettings, RecordingState};
use crate::settings;
use crate::storage::LocalStore;
use crate::worker_bridge::WorkerConfig;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tempfile::tempdir;

const NANO: &str = "cohere-transcribe-2.0-nano";
const WAIT: Duration = Duration::from_secs(10);

fn sha(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn unavailable_worker() -> WorkerConfig {
    WorkerConfig {
        program: "lectra-worker-binary-that-does-not-exist".into(),
        args: vec![],
        cwd: None,
        env: vec![],
        request_timeout_ms: 2_000,
        max_restarts: 0,
    }
}

/// In-memory transport: serves `payload` in `chunk`-sized reads with an optional delay.
struct FakeDownloader {
    payload: Vec<u8>,
    chunk: usize,
    delay: Duration,
    fail_open: Option<String>,
    fail_after: Option<usize>,
    advertise_len: Option<u64>,
    opens: AtomicUsize,
}

impl FakeDownloader {
    fn new(payload: &[u8]) -> Self {
        Self {
            payload: payload.to_vec(),
            chunk: 7,
            delay: Duration::ZERO,
            fail_open: None,
            fail_after: None,
            advertise_len: Some(payload.len() as u64),
            opens: AtomicUsize::new(0),
        }
    }
}

struct FakeBody {
    data: Vec<u8>,
    pos: usize,
    chunk: usize,
    delay: Duration,
    fail_after: Option<usize>,
    len: Option<u64>,
}

impl Read for FakeBody {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if let Some(limit) = self.fail_after {
            if self.pos >= limit {
                return Err(io::Error::new(io::ErrorKind::ConnectionReset, "network dropped"));
            }
        }
        if !self.delay.is_zero() {
            thread::sleep(self.delay);
        }
        let n = self.chunk.min(buf.len()).min(self.data.len() - self.pos);
        buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

impl DownloadBody for FakeBody {
    fn content_length(&self) -> Option<u64> {
        self.len
    }
}

impl ModelDownloader for FakeDownloader {
    fn open(&self, _url: &str) -> Result<Box<dyn DownloadBody>, String> {
        self.opens.fetch_add(1, Ordering::SeqCst);
        if let Some(e) = &self.fail_open {
            return Err(e.clone());
        }
        Ok(Box::new(FakeBody {
            data: self.payload.clone(),
            pos: 0,
            chunk: self.chunk,
            delay: self.delay,
            fail_after: self.fail_after,
            len: self.advertise_len,
        }))
    }
}

fn manager(dir: &Path, d: FakeDownloader) -> Arc<ModelManager> {
    let m = ModelManager::new(dir.join("models"), Arc::new(d));
    m.set_disk_reserve_bytes(0);
    m
}

fn files_in(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(dir)
        .map(|r| r.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    v.sort();
    v
}

/// Tiny HTTP server on 127.0.0.1. `handler(request_line, body) -> raw response bytes`.
fn mock_server<F>(handler: F) -> (String, thread::JoinHandle<()>)
where
    F: Fn(&str, &str) -> Vec<u8> + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let h = thread::spawn(move || {
        listener.set_nonblocking(false).unwrap();
        for stream in listener.incoming().take(16) {
            let Ok(mut stream) = stream else { break };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request_line = String::new();
            reader.read_line(&mut request_line).unwrap();
            let mut len = 0usize;
            loop {
                let mut l = String::new();
                reader.read_line(&mut l).unwrap();
                if l == "\r\n" || l.is_empty() {
                    break;
                }
                if let Some(v) = l.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap_or(0);
                }
            }
            let mut body = vec![0u8; len];
            reader.read_exact(&mut body).unwrap();
            if request_line.contains("/__stop") {
                break;
            }
            let resp = handler(request_line.trim(), &String::from_utf8_lossy(&body));
            let _ = stream.write_all(&resp);
            let _ = stream.flush();
        }
    });
    (base, h)
}

fn stop_server(base: &str, h: thread::JoinHandle<()>) {
    let u = parse_loopback_http(&format!("{}/__stop", base)).unwrap();
    let _ = loopback_request("GET", &u, None, Duration::from_secs(1), Duration::from_millis(200));
    let _ = h.join();
}

fn http_ok(body: &[u8]) -> Vec<u8> {
    let mut r = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
    r.extend_from_slice(body);
    r
}

fn unused_port_base() -> String {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    drop(l);
    format!("http://127.0.0.1:{}", port)
}

// ---------------------------------------------------------------------------------- catalog

#[test]
fn catalog_lists_all_spec_models_not_installed() {
    let dir = tempdir().unwrap();
    let m = manager(dir.path(), FakeDownloader::new(b""));
    let list = m.list();
    let ids: Vec<&str> = list.iter().map(|s| s.model_id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "cohere-transcribe-2.0",
            "cohere-transcribe-2.0-nano",
            "faster-whisper-large-v3",
            "qwen3:8b",
            "qwen3:4b",
            "gemma3:4b",
            "qwen3:14b",
            "qwen3-embedding:0.6b",
            "bge-m3"
        ]
    );
    for s in &list {
        assert_eq!(s.state, ModelState::NotInstalled);
        assert_eq!(s.progress, 0.0);
        assert_eq!(s.downloaded_bytes, 0);
        assert!(s.local_path.is_none());
        assert_eq!(s.verification, VerificationStatus::NotVerified);
        assert!(s.local_dir.starts_with(&dir.path().join("models").to_string_lossy().into_owned()));
    }
    let by = |id: &str| list.iter().find(|s| s.model_id == id).unwrap().clone();
    assert_eq!(by("cohere-transcribe-2.0").kind, ModelKind::Asr);
    assert_eq!(by("cohere-transcribe-2.0").parameters, "2B");
    assert_eq!(by("cohere-transcribe-2.0").recommended_ram_gb, Some(16));
    assert_eq!(by("cohere-transcribe-2.0").approx_bytes, 4_200_000_000);
    assert!(by(NANO).low_memory);
    assert_eq!(by(NANO).approx_bytes, 950_000_000);
    assert_eq!(by("faster-whisper-large-v3").approx_bytes, 3_100_000_000);
    // 2026 local Japanese LLM / embedding line-up (all via Ollama, tag == id).
    let llm = |id: &str, gb_x10: u64, ram: Option<u32>, low: bool| {
        let s = by(id);
        assert_eq!(s.kind, ModelKind::Llm, "{}", id);
        assert_eq!(s.install_method, InstallMethod::Ollama, "{}", id);
        assert_eq!(s.ollama_tag.as_deref(), Some(id));
        assert_eq!(s.approx_bytes, gb_x10 * 100_000_000, "{}", id);
        assert_eq!(s.recommended_ram_gb, ram, "{}", id);
        assert_eq!(s.low_memory, low, "{}", id);
    };
    llm("qwen3:8b", 52, Some(16), false);
    llm("qwen3:4b", 26, Some(8), true);
    llm("gemma3:4b", 33, Some(8), true);
    llm("qwen3:14b", 93, Some(24), false);
    assert_eq!(by("qwen3:8b").display_name, "Qwen3 8B");
    assert_eq!(by("gemma3:4b").display_name, "Gemma 3 4B");
    assert_eq!(by("qwen3:14b").display_name, "Qwen3 14B");
    for (id, bytes) in [("qwen3-embedding:0.6b", 640_000_000), ("bge-m3", 1_200_000_000)] {
        let s = by(id);
        assert_eq!(s.kind, ModelKind::Embedding);
        assert!(s.low_memory);
        assert_eq!(s.ollama_tag.as_deref(), Some(id));
        assert_eq!(s.approx_bytes, bytes);
    }
    assert_eq!(by("qwen3-embedding:0.6b").display_name, "Qwen3 Embedding 0.6B");
    assert_eq!(by("bge-m3").display_name, "BGE-M3");
    // The settings default LLM is in the catalog.
    assert!(list.iter().any(|s| s.model_id == crate::models::AppSettings::default().llm_model_id));
    // Windows-safe dir names for ids containing ':'
    assert!(by("qwen3:8b").local_dir.ends_with("qwen3_8b"));
    assert!(by("qwen3-embedding:0.6b").local_dir.ends_with("qwen3-embedding_0.6b"));
    assert!(m.status("nope").is_err());
}

#[test]
fn url_policy_rejects_non_https_and_credentials() {
    assert!(validate_source_url("https://huggingface.co/x/y/resolve/main/model.bin").is_ok());
    assert!(validate_source_url("http://127.0.0.1:8080/m.bin").is_ok());
    assert!(validate_source_url("http://localhost/m.bin").is_ok());
    assert!(validate_source_url("http://[::1]:9/m.bin").is_ok());
    for bad in [
        "http://example.com/m.bin",
        "http://127.0.0.1.evil.com/m.bin",
        "http://localhost@evil.com/m.bin",
        "ftp://example.com/m.bin",
        "file:///etc/passwd",
        "https://user:pass@example.com/m.bin",
        "https://example.com/m.bin?token=abc",
        "https://",
        "",
    ] {
        assert!(validate_source_url(bad).is_err(), "{} should be rejected", bad);
    }
    let dir = tempdir().unwrap();
    let m = manager(dir.path(), FakeDownloader::new(b"x"));
    assert!(m.start_download(NANO, Some("http://example.com/m.bin"), None).is_err());
    assert!(m.start_download(NANO, Some("https://example.com/m.bin"), Some("zz")).is_err());
    assert!(m.start_download("unknown-model", Some("https://example.com/m.bin"), None).is_err());
    assert_eq!(m.status(NANO).unwrap().state, ModelState::NotInstalled);
    // No pinned URL and no source_url: clear failure status, not a fabricated URL.
    let st = m.start_download(NANO, None, None).unwrap();
    assert_eq!(st.state, ModelState::Failed);
    assert!(st.error.unwrap().contains("source_url"));
}

// ---------------------------------------------------------------------------------- download

#[test]
fn fake_transport_download_verifies_sha_and_installs_atomically() {
    let dir = tempdir().unwrap();
    let payload: Vec<u8> = (0..10_000u32).map(|i| (i % 251) as u8).collect();
    let m = manager(dir.path(), FakeDownloader::new(&payload));
    let started = m
        .start_download(NANO, Some("https://example.invalid/nano/model.safetensors?sig=abc"), Some(&sha(&payload).to_uppercase()))
        .unwrap();
    assert_eq!(started.state, ModelState::Downloading);
    // Signed query strings are never persisted.
    assert_eq!(started.source_url.as_deref(), Some("https://example.invalid/nano/model.safetensors"));

    let st = m.wait(NANO, WAIT).unwrap();
    assert_eq!(st.state, ModelState::Installed, "{:?}", st.error);
    assert_eq!(st.verification, VerificationStatus::Verified);
    assert_eq!(st.downloaded_bytes, payload.len() as u64);
    assert_eq!(st.total_bytes, Some(payload.len() as u64));
    assert!(!st.total_is_estimate);
    assert_eq!(st.progress, 1.0);
    assert_eq!(st.sha256.as_deref(), Some(sha(&payload).as_str()));

    let mdir = m.model_dir(NANO);
    assert_eq!(files_in(&mdir), ["model.json", "model.safetensors"]);
    assert_eq!(fs::read(mdir.join("model.safetensors")).unwrap(), payload);
    let manifest: ModelManifest = serde_json::from_slice(&fs::read(mdir.join("model.json")).unwrap()).unwrap();
    assert_eq!(manifest.model_id, NANO);
    assert_eq!(manifest.sha256.as_deref(), Some(sha(&payload).as_str()));
    assert_eq!(manifest.verification, VerificationStatus::Verified);
    assert!(!manifest.source_url.unwrap().contains("sig="));

    // State survives a restart (rebuilt from model.json).
    let m2 = manager(dir.path(), FakeDownloader::new(b""));
    let st2 = m2.status(NANO).unwrap();
    assert_eq!(st2.state, ModelState::Installed);
    assert_eq!(st2.verification, VerificationStatus::Verified);

    // verify_model re-hashes; tampering is detected.
    assert_eq!(m2.verify(NANO).unwrap().state, ModelState::Installed);
    fs::write(mdir.join("model.safetensors"), b"tampered").unwrap();
    let bad = m2.verify(NANO).unwrap();
    assert_eq!(bad.state, ModelState::Failed);
    assert_eq!(bad.verification, VerificationStatus::Mismatch);
    fs::remove_file(mdir.join("model.safetensors")).unwrap();
    assert_eq!(m2.verify(NANO).unwrap().verification, VerificationStatus::Missing);
}

#[test]
fn unpinned_hash_is_recorded_and_used_for_reverification() {
    let dir = tempdir().unwrap();
    let m = manager(dir.path(), FakeDownloader::new(b"weights-without-pinned-hash"));
    m.start_download(NANO, Some("https://example.invalid/m"), None).unwrap();
    let st = m.wait(NANO, WAIT).unwrap();
    assert_eq!(st.state, ModelState::Installed);
    assert_eq!(st.verification, VerificationStatus::Unpinned);
    assert_eq!(st.sha256.as_deref(), Some(sha(b"weights-without-pinned-hash").as_str()));
    assert!(st.notice.is_some());
    assert_eq!(m.verify(NANO).unwrap().verification, VerificationStatus::Unpinned);
}

#[test]
fn corrupted_sha256_is_rejected_and_partial_file_removed() {
    let dir = tempdir().unwrap();
    let m = manager(dir.path(), FakeDownloader::new(b"corrupted bytes from a bad mirror"));
    m.start_download(NANO, Some("https://example.invalid/m"), Some(&"a".repeat(64))).unwrap();
    let st = m.wait(NANO, WAIT).unwrap();
    assert_eq!(st.state, ModelState::Failed);
    assert_eq!(st.verification, VerificationStatus::Mismatch);
    assert!(st.error.as_deref().unwrap().contains("SHA-256 mismatch"));
    assert!(st.local_path.is_none());
    // Nothing left behind: no .part, no final file, no manifest.
    assert!(!m.model_dir(NANO).exists(), "{:?}", files_in(&m.model_dir(NANO)));
    // After restart it is simply not installed.
    assert_eq!(manager(dir.path(), FakeDownloader::new(b"")).status(NANO).unwrap().state, ModelState::NotInstalled);
}

#[test]
fn truncated_or_interrupted_download_fails_cleanly() {
    let dir = tempdir().unwrap();
    let mut d = FakeDownloader::new(b"0123456789");
    d.advertise_len = Some(100);
    let m = manager(dir.path(), d);
    m.start_download(NANO, Some("https://example.invalid/m"), None).unwrap();
    let st = m.wait(NANO, WAIT).unwrap();
    assert_eq!(st.state, ModelState::Failed);
    assert!(st.error.unwrap().contains("truncated"));
    assert!(!m.model_dir(NANO).exists());

    let dir = tempdir().unwrap();
    let mut d = FakeDownloader::new(&[1u8; 1000]);
    d.fail_after = Some(100);
    let m = manager(dir.path(), d);
    m.start_download(NANO, Some("https://example.invalid/m"), None).unwrap();
    let st = m.wait(NANO, WAIT).unwrap();
    assert_eq!(st.state, ModelState::Failed);
    assert!(st.error.unwrap().contains("interrupted"));
    assert!(!m.model_dir(NANO).exists());
}

#[test]
fn insufficient_disk_space_fails_before_writing() {
    let dir = tempdir().unwrap();
    let m = manager(dir.path(), FakeDownloader::new(b"tiny"));
    if free_disk_bytes(m.models_dir()).is_none() {
        eprintln!("skipping: free disk space unknown on this platform");
        return;
    }
    m.set_disk_reserve_bytes(u64::MAX / 2);
    m.start_download(NANO, Some("https://example.invalid/m"), None).unwrap();
    let st = m.wait(NANO, WAIT).unwrap();
    assert_eq!(st.state, ModelState::Failed);
    assert!(st.error.unwrap().contains("insufficient disk space"));
    assert!(!m.model_dir(NANO).exists());
}

#[test]
fn local_mock_http_server_streaming_download() {
    let payload: Vec<u8> = (0..300_000u32).map(|i| (i * 7 % 256) as u8).collect();
    let served = payload.clone();
    let (base, h) = mock_server(move |line, _| {
        if line.starts_with("GET /models/nano.bin ") {
            http_ok(&served)
        } else {
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".to_vec()
        }
    });
    let dir = tempdir().unwrap();
    let m = ModelManager::new(dir.path().join("models"), Arc::new(HttpDownloader::default()));
    m.set_disk_reserve_bytes(0);
    m.start_download(NANO, Some(&format!("{}/models/nano.bin", base)), Some(&sha(&payload))).unwrap();
    let st = m.wait(NANO, WAIT).unwrap();
    assert_eq!(st.state, ModelState::Installed, "{:?}", st.error);
    assert_eq!(st.verification, VerificationStatus::Verified);
    assert_eq!(fs::read(m.model_dir(NANO).join("model.safetensors")).unwrap(), payload);

    // 404 -> failed, nothing installed
    m.start_download("faster-whisper-large-v3", Some(&format!("{}/missing.bin", base)), None).unwrap();
    let st = m.wait("faster-whisper-large-v3", WAIT).unwrap();
    assert_eq!(st.state, ModelState::Failed);
    assert!(st.error.unwrap().contains("HTTP 404"));
    assert!(!m.model_dir("faster-whisper-large-v3").exists());
    stop_server(&base, h);
}

#[test]
fn cancellation_and_delete_cleanup() {
    let dir = tempdir().unwrap();
    let mut d = FakeDownloader::new(&vec![9u8; 4_000]);
    d.chunk = 10;
    d.delay = Duration::from_millis(5);
    let m = manager(dir.path(), d);
    m.start_download(NANO, Some("https://example.invalid/m"), None).unwrap();
    // Idempotent while active: a second start returns the in-flight status.
    assert_eq!(m.start_download(NANO, Some("https://example.invalid/m"), None).unwrap().state, ModelState::Downloading);
    let deadline = std::time::Instant::now() + WAIT;
    while m.status(NANO).unwrap().downloaded_bytes == 0 && std::time::Instant::now() < deadline {
        thread::sleep(Duration::from_millis(5));
    }
    let partial = m.model_dir(NANO).join("model.safetensors.part");
    assert!(partial.exists(), "partial file should exist mid-download");
    let st = m.cancel(NANO).unwrap();
    assert_eq!(st.state, ModelState::Cancelled);
    assert_eq!(st.downloaded_bytes, 0);
    assert!(st.error.is_none());
    assert!(!partial.exists());
    assert!(!m.model_dir(NANO).exists());
    // Cancel on an idle model is a no-op.
    assert_eq!(m.cancel(NANO).unwrap().state, ModelState::Cancelled);

    // Delete: installs then removes weights + manifest; delete also stops an active download.
    let dir2 = tempdir().unwrap();
    let m2 = manager(dir2.path(), FakeDownloader::new(b"weights"));
    m2.start_download(NANO, Some("https://example.invalid/m"), None).unwrap();
    assert_eq!(m2.wait(NANO, WAIT).unwrap().state, ModelState::Installed);
    let st = m2.delete(NANO).unwrap();
    assert_eq!(st.state, ModelState::NotInstalled);
    assert!(!m2.model_dir(NANO).exists());
    assert_eq!(m2.verify(NANO).unwrap().state, ModelState::NotInstalled);

    let mut slow = FakeDownloader::new(&vec![1u8; 4_000]);
    slow.chunk = 10;
    slow.delay = Duration::from_millis(5);
    let dir3 = tempdir().unwrap();
    let m3 = manager(dir3.path(), slow);
    m3.start_download(NANO, Some("https://example.invalid/m"), None).unwrap();
    thread::sleep(Duration::from_millis(30));
    assert_eq!(m3.delete(NANO).unwrap().state, ModelState::NotInstalled);
    assert!(!m3.model_dir(NANO).exists());
}

#[test]
fn failed_redownload_keeps_previous_install_and_stale_part_is_cleaned() {
    let dir = tempdir().unwrap();
    let m = manager(dir.path(), FakeDownloader::new(b"good weights"));
    m.start_download(NANO, Some("https://example.invalid/m"), Some(&sha(b"good weights"))).unwrap();
    assert_eq!(m.wait(NANO, WAIT).unwrap().state, ModelState::Installed);
    // Re-download with a wrong hash: previous verified install stays usable.
    m.start_download(NANO, Some("https://example.invalid/m"), Some(&"b".repeat(64))).unwrap();
    let st = m.wait(NANO, WAIT).unwrap();
    assert_eq!(st.state, ModelState::Installed);
    assert!(st.notice.unwrap().contains("previous installation kept"));
    assert_eq!(fs::read(m.model_dir(NANO).join("model.safetensors")).unwrap(), b"good weights");

    // A crash leaves a stale .part; the next start removes it.
    fs::write(m.model_dir(NANO).join("model.safetensors.part"), b"stale").unwrap();
    let _ = manager(dir.path(), FakeDownloader::new(b""));
    assert_eq!(files_in(&m.model_dir(NANO)), ["model.json", "model.safetensors"]);
}

#[test]
fn ollama_pull_progress_and_reachability() {
    let (base, h) = mock_server(|line, body| {
        if line.starts_with("POST /api/pull") {
            assert!(body.contains("gemma3:4b"), "{}", body);
            let lines = concat!(
                "{\"status\":\"pulling manifest\"}\n",
                "{\"status\":\"pulling abc\",\"digest\":\"sha256:abc\",\"total\":1000,\"completed\":500}\n",
                "{\"status\":\"pulling abc\",\"digest\":\"sha256:abc\",\"total\":1000,\"completed\":1000}\n",
                "{\"status\":\"verifying sha256 digest\"}\n",
                "{\"status\":\"success\"}\n"
            );
            // chunked transfer-encoding, as Ollama streams it
            let mut r = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: application/x-ndjson\r\n\r\n".to_vec();
            for l in lines.split_inclusive('\n') {
                r.extend_from_slice(format!("{:x}\r\n{}\r\n", l.len(), l).as_bytes());
            }
            r.extend_from_slice(b"0\r\n\r\n");
            r
        } else if line.starts_with("GET /api/tags") {
            http_ok(br#"{"models":[{"name":"gemma3:4b"},{"name":"bge-m3:latest"}]}"#)
        } else {
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".to_vec()
        }
    });
    let dir = tempdir().unwrap();
    let m = manager(dir.path(), FakeDownloader::new(b""));
    m.set_ollama_base_url(&base);
    assert!(m.ollama_reachable(Duration::from_secs(2)));
    m.start_download("gemma3:4b", None, None).unwrap();
    let st = m.wait("gemma3:4b", WAIT).unwrap();
    assert_eq!(st.state, ModelState::Installed, "{:?}", st.error);
    assert_eq!(st.verification, VerificationStatus::DelegatedToRuntime);
    assert_eq!(st.downloaded_bytes, 1000);
    assert!(m.model_dir("gemma3:4b").join(MANIFEST_FILE).exists());
    assert_eq!(m.verify("gemma3:4b").unwrap().state, ModelState::Installed);
    // bge-m3 pulled outside Lectra is discovered by verify.
    assert_eq!(m.verify("bge-m3").unwrap().state, ModelState::Installed);
    // Deleting only removes Lectra's record; user is told how to remove it from Ollama.
    let del = m.delete("gemma3:4b").unwrap();
    assert!(del.notice.unwrap().contains("ollama rm"));
    stop_server(&base, h);

    // Ollama down: clean failure, never panics.
    let dir = tempdir().unwrap();
    let m = manager(dir.path(), FakeDownloader::new(b""));
    m.set_ollama_base_url(&unused_port_base());
    assert!(!m.ollama_reachable(Duration::from_millis(300)));
    m.start_download("qwen3:8b", None, None).unwrap();
    let st = m.wait("qwen3:8b", WAIT).unwrap();
    assert_eq!(st.state, ModelState::Failed);
    assert!(st.error.unwrap().contains("Ollama is not reachable"));
}

// ---------------------------------------------------------------------------------- precheck / onboarding

#[test]
fn environment_precheck_reports_manual_fallback_and_non_blocking_items() {
    let dir = tempdir().unwrap();
    let state = AppState::new_with_downloader(LocalStore::open(dir.path()).unwrap(), unavailable_worker(), Arc::new(FakeDownloader::new(b"")));
    state.models.set_ollama_base_url(&unused_port_base());
    let p = state.environment_precheck(true);
    assert_eq!(p.os, std::env::consts::OS);
    assert_eq!(p.arch, std::env::consts::ARCH);
    assert!(p.models_dir_writable);
    assert_eq!(p.models_dir, dir.path().join("models").to_string_lossy());
    assert!(!p.zoom_sdk_available);
    assert!(p.zoom_manual_fallback);
    assert!(!p.worker_available);
    assert_eq!(p.ollama_reachable, Some(false));
    assert_eq!(p.audio_permission, "unknown");
    assert!(p.installed_models.is_empty());
    assert!(!p.transcription_ready);
    let item = |id: &str| p.items.iter().find(|i| i.id == id).unwrap_or_else(|| panic!("missing {}", id)).clone();
    for id in ["python_worker", "ollama", "zoom_sdk", "asr_model", "audio_permission"] {
        assert!(!item(id).blocking, "{} must not block recording", id);
    }
    assert!(item("zoom_sdk").detail.contains("manual"));
    assert_eq!(item("data_dir_writable").status, CheckStatus::Ok);
    if p.free_disk_bytes.map(|f| f >= MIN_FREE_FOR_RECORDING).unwrap_or(true) {
        assert!(p.recording_ready);
    }
    // Skipping Ollama is honored.
    assert_eq!(state.environment_precheck(false).ollama_reachable, None);
    // SDK readiness is reflected when available.
    state.recorder.lock().unwrap().set_sdk_available(true);
    let p2 = state.environment_precheck(false);
    assert!(p2.zoom_sdk_available && !p2.zoom_manual_fallback);
}

#[test]
fn onboarding_completion_and_models_dir_override_persist() {
    let dir = tempdir().unwrap();
    {
        let state = AppState::new(LocalStore::open(dir.path()).unwrap(), unavailable_worker());
        let s = state.get_app_settings().unwrap();
        assert!(!s.onboarding_completed);
        assert!(s.models_dir_override.is_none());
        let done = state.complete_onboarding().unwrap();
        assert!(done.onboarding_completed);
        // Defaults stay safe.
        assert!(!done.auto_record_enabled && done.server_url.is_none());
        assert!(state.complete_onboarding().unwrap().onboarding_completed); // idempotent

        let mut bad = done.clone();
        bad.models_dir_override = Some("relative/models".into());
        assert!(state.save_app_settings(&bad).is_err());
        let mut good = done.clone();
        good.models_dir_override = Some(dir.path().join("custom-models").to_string_lossy().into_owned());
        state.save_app_settings(&good).unwrap();
    }
    let store = LocalStore::open(dir.path()).unwrap();
    let s = settings::load_app_settings(&store).unwrap();
    assert!(s.onboarding_completed);
    let state = AppState::new(store, unavailable_worker());
    assert_eq!(state.models.models_dir(), dir.path().join("custom-models"));

    // Settings JSON from an older UI without the new fields still deserializes.
    let old: AppSettings = serde_json::from_value(serde_json::json!({"language": "en", "theme": "dark"})).unwrap();
    assert!(!old.onboarding_completed);
}

#[test]
fn worker_receives_models_dir_env() {
    let dir = tempdir().unwrap();
    let state = AppState::new(LocalStore::open(dir.path()).unwrap(), unavailable_worker());
    let env = state.worker.lock().unwrap().config().env.clone();
    let models = dir.path().join("models").to_string_lossy().into_owned();
    assert!(env.iter().any(|(k, v)| k == "LECTRA_MODELS_DIR" && *v == models), "{:?}", env);
}

// ---------------------------------------------------------------------------------- self-test

#[test]
fn test_tone_wav_is_valid_one_second_pcm() {
    let wav = test_tone_wav(16_000, 1_000, 440.0, 0.1);
    let info = inspect_wav(&wav).unwrap();
    assert_eq!(info, WavInfo { sample_rate: 16_000, channels: 1, bits_per_sample: 16, data_bytes: 32_000, duration_ms: 1_000 });
    assert!(inspect_wav(&test_tone_wav(16_000, 1_000, 0.0, 0.0)).is_ok()); // silence is valid
    assert!(inspect_wav(b"RIFF\0\0\0\0WAVE").is_err());
    assert!(inspect_wav(b"not a wav").is_err());
}

#[test]
fn self_test_without_worker_or_weights_fails_cleanly_and_touches_no_sessions() {
    let dir = tempdir().unwrap();
    let state = AppState::new_with_downloader(LocalStore::open(dir.path()).unwrap(), unavailable_worker(), Arc::new(FakeDownloader::new(b"")));
    let r = state.run_model_self_test("cohere-transcribe-2.0").unwrap();
    assert!(!r.passed);
    assert!(r.audio_valid);
    assert_eq!(r.audio.as_ref().unwrap().duration_ms, 1_000);
    assert!(!r.weights_installed);
    assert!(!r.worker_available);
    assert!(r.reasons.iter().any(|x| x.contains("install it first")), "{:?}", r.reasons);
    assert!(r.reasons.iter().any(|x| x.contains("worker unavailable")), "{:?}", r.reasons);
    assert!(r.scratch_cleaned);
    assert!(files_in(&dir.path().join("tmp")).is_empty());
    assert!(state.store.lock().unwrap().list_sessions().unwrap().is_empty());
    assert!(state.run_model_self_test("nope").is_err());

    // LLM self-test with Ollama down: clean failure.
    state.models.set_ollama_base_url(&unused_port_base());
    let r = state.run_model_self_test("gemma3:4b").unwrap();
    assert!(!r.passed);
    assert_eq!(r.runtime_available, Some(false));
}

#[cfg(unix)]
#[test]
fn self_test_parses_worker_report_and_requires_installed_weights() {
    let dir = tempdir().unwrap();
    let reply = r#"{"id":"req-1","ok":true,"result":{"passed":true,"runtime_available":true,"fallback_used":false,"segment_count":1,"transcript_preview":"(tone)","audio":{"valid":true},"adapter":{"model_id":"cohere-transcribe-2.0-nano"},"reasons":[]}}"#;
    let worker = WorkerConfig {
        program: "sh".into(),
        args: vec!["-c".into(), format!("read line; echo '{}'; read line", reply)],
        cwd: None,
        env: vec![],
        request_timeout_ms: 5_000,
        max_restarts: 0,
    };
    let state = AppState::new_with_downloader(LocalStore::open(dir.path()).unwrap(), worker, Arc::new(FakeDownloader::new(b"nano-weights")));
    state.models.set_disk_reserve_bytes(0);
    state.start_model_download(NANO, Some("https://example.invalid/nano"), None).unwrap();
    assert_eq!(state.models.wait(NANO, WAIT).unwrap().state, ModelState::Installed);
    let r = state.run_model_self_test(NANO).unwrap();
    assert!(r.worker_available && r.weights_installed && r.audio_valid);
    assert_eq!(r.runtime_available, Some(true));
    assert_eq!(r.transcript_preview.as_deref(), Some("(tone)"));
    assert!(r.passed, "{:?}", r.reasons);
    assert!(r.scratch_cleaned);
    assert!(state.store.lock().unwrap().list_sessions().unwrap().is_empty());
}

/// Runs against `desktop/worker/.venv` when present: missing runtime is reported, not faked.
#[test]
fn self_test_with_real_python_worker_reports_missing_runtime() {
    let worker_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../worker");
    let python = if cfg!(windows) { worker_dir.join(".venv/Scripts/python.exe") } else { worker_dir.join(".venv/bin/python") };
    if !python.exists() {
        eprintln!("skipping: {} not found", python.display());
        return;
    }
    let dir = tempdir().unwrap();
    let worker = WorkerConfig {
        program: python.to_string_lossy().into_owned(),
        args: vec!["-m".into(), "lectra_worker.main".into()],
        cwd: Some(worker_dir),
        env: vec![],
        request_timeout_ms: 30_000,
        max_restarts: 0,
    };
    let state = AppState::new_with_downloader(LocalStore::open(dir.path()).unwrap(), worker, Arc::new(FakeDownloader::new(b"not-real-weights")));
    state.models.set_disk_reserve_bytes(0);
    state.start_model_download(NANO, Some("https://example.invalid/nano"), None).unwrap();
    assert_eq!(state.models.wait(NANO, WAIT).unwrap().state, ModelState::Installed);

    let health = state.worker_health().unwrap();
    let installed = health.installed_models.as_array().cloned().unwrap_or_default();
    assert!(installed.iter().any(|m| m["model_id"] == NANO && m["file_present"] == true), "{:?}", installed);

    let r = state.run_model_self_test(NANO).unwrap();
    assert!(r.worker_available && r.audio_valid && r.weights_installed);
    assert!(!r.passed, "no real Cohere runtime binding exists yet");
    assert!(r.fallback_used);
    assert!(r.reasons.iter().any(|x| x.contains("binding not implemented") || x.contains("runtime not installed")), "{:?}", r.reasons);
    assert!(r.scratch_cleaned);
}

// ---------------------------------------------------------------------------------- MUST: recording-only

#[test]
fn recording_works_offline_when_every_model_download_fails() {
    let dir = tempdir().unwrap();
    let mut d = FakeDownloader::new(b"");
    d.fail_open = Some("network unreachable (offline)".into());
    let state = AppState::new_with_downloader(LocalStore::open(dir.path()).unwrap(), unavailable_worker(), Arc::new(d));
    state.models.set_ollama_base_url(&unused_port_base());

    for s in state.list_models() {
        let _ = state.start_model_download(&s.model_id, Some("https://example.invalid/w"), None).unwrap();
    }
    for s in state.list_models() {
        let st = state.models.wait(&s.model_id, WAIT).unwrap();
        assert_eq!(st.state, ModelState::Failed, "{}", s.model_id);
    }
    // Ollama-backed pulls fail too (Ollama down).
    state.start_model_download("bge-m3", None, None).unwrap();
    assert_eq!(state.models.wait("bge-m3", WAIT).unwrap().state, ModelState::Failed);
    assert!(state.models.installed_ids().is_empty());

    // Recording-only mode is fully usable.
    let session = state.start_manual_recording("Offline lecture", None, vec![]).unwrap();
    for i in 0..3 {
        state
            .append_recording_chunk("remote", i * 30_000, (i + 1) * 30_000, 16_000, 1, 0, "audio/wav", "wav", &test_tone_wav(16_000, 100, 440.0, 0.1))
            .unwrap();
    }
    state.pause_recording().unwrap();
    state.resume_recording().unwrap();
    assert_eq!(state.stop_recording().unwrap(), RecordingState::Idle);
    let store = state.store.lock().unwrap();
    let saved = store.get_session(&session.session_id).unwrap();
    assert_eq!(saved.recording_state, RecordingState::Finalized);
    assert_eq!(store.list_audio_chunks(&session.session_id).unwrap().len(), 3);
    assert_eq!(store.recover_chunks_from_manifest(&session.session_id).unwrap().len(), 3);
    drop(store);

    let p = state.environment_precheck(true);
    assert!(!p.transcription_ready);
    if p.free_disk_bytes.map(|f| f >= MIN_FREE_FOR_RECORDING).unwrap_or(true) {
        assert!(p.recording_ready);
    }
    // Onboarding can still be completed in recording-only mode.
    assert!(state.complete_onboarding().unwrap().onboarding_completed);
}

// ---------------------------------------------------------------- M5: stalled transfer cancel

/// A body whose `read` blocks forever (stalled network) until its abort handle fires.
struct StalledBody {
    aborted: Arc<(std::sync::Mutex<bool>, std::sync::Condvar)>,
}

impl Read for StalledBody {
    fn read(&mut self, _buf: &mut [u8]) -> io::Result<usize> {
        let (m, cv) = &*self.aborted;
        let mut g = m.lock().unwrap();
        while !*g {
            g = cv.wait(g).unwrap();
        }
        Err(io::Error::new(io::ErrorKind::BrokenPipe, "transfer killed"))
    }
}

impl DownloadBody for StalledBody {
    fn abort_handle(&self) -> Option<AbortHandle> {
        let a = Arc::clone(&self.aborted);
        Some(Arc::new(move || {
            let (m, cv) = &*a;
            *m.lock().unwrap() = true;
            cv.notify_all();
        }))
    }
}

struct StalledDownloader;

impl ModelDownloader for StalledDownloader {
    fn open(&self, _url: &str) -> Result<Box<dyn DownloadBody>, String> {
        Ok(Box::new(StalledBody { aborted: Arc::new((std::sync::Mutex::new(false), std::sync::Condvar::new())) }))
    }
}

#[test]
fn cancel_kills_a_stalled_transfer_immediately() {
    let dir = tempdir().unwrap();
    let m = ModelManager::new(dir.path().join("models"), Arc::new(StalledDownloader));
    m.set_disk_reserve_bytes(0);
    m.start_download(NANO, Some("https://example.invalid/m"), None).unwrap();
    thread::sleep(Duration::from_millis(100)); // let the worker block inside read()
    let t0 = std::time::Instant::now();
    let st = m.cancel(NANO).unwrap();
    assert_eq!(st.state, ModelState::Cancelled, "{:?}", st);
    assert!(t0.elapsed() < Duration::from_secs(5), "cancel took {:?}", t0.elapsed());
    assert!(files_in(&m.model_dir(NANO)).iter().all(|f| !f.ends_with(".part")));
}

#[test]
fn curl_transport_uses_absolute_system_path_and_stall_limits() {
    let d = HttpDownloader::default();
    if cfg!(target_os = "macos") {
        assert_eq!(d.curl_program, "/usr/bin/curl");
        assert_eq!(system_tool("sw_vers"), "/usr/bin/sw_vers");
    }
    assert_eq!(d.min_speed_bytes_per_sec, 1024);
    assert_eq!(d.stall_seconds, 60);
    assert!(d.max_filesize_bytes > 0);
}
