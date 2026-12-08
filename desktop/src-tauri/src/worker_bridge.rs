//! Process-isolated launcher and JSON-lines stdio IPC client for the local inference worker
//! (`desktop/worker`, `LocalInferenceWorker`). SPEC-01 §2.1: ワーカーのクラッシュで録音プロセスが
//! 停止しないこと.
//!
//! Isolation guarantees:
//! - The worker is a separate OS process, started lazily on first use (the app starts and
//!   records without Python installed).
//! - Every failure mode (spawn failure, broken pipe, EOF/exit, timeout, garbage output) is
//!   returned as a `WorkerError` value. Nothing here panics, and the bridge never touches the
//!   recorder or the store, so callers hold no recorder lock while talking to the worker.
//! - A hung worker is killed after `request_timeout`; a crashed worker is restarted on the next
//!   call up to `max_restarts` times, after which it reports `Unavailable` until `reset()`.
//! - stderr is drained continuously (no pipe-buffer deadlock); only a redacted last line is kept.

use crate::models::{SessionPolicy, Summary, TranscriptRevision};
use crate::policy::redact_log_message;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use thiserror::Error;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerConfig {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env: Vec<(String, String)>,
    pub request_timeout_ms: u64,
    pub max_restarts: u32,
}

impl WorkerConfig {
    /// `uv run --project <worker_dir> python -m lectra_worker.main` (offline once synced).
    pub fn uv_project(worker_dir: &Path) -> Self {
        Self {
            program: "uv".into(),
            args: vec![
                "run".into(),
                "--quiet".into(),
                "--offline".into(),
                "--project".into(),
                worker_dir.to_string_lossy().into_owned(),
                "python".into(),
                "-m".into(),
                "lectra_worker.main".into(),
            ],
            cwd: Some(worker_dir.to_path_buf()),
            env: vec![("PYTHONUNBUFFERED".into(), "1".into())],
            request_timeout_ms: 120_000,
            max_restarts: 3,
        }
    }

    /// Resolve from `LECTRA_WORKER_PROGRAM` (+ space separated `LECTRA_WORKER_ARGS`) or
    /// `LECTRA_WORKER_DIR`, falling back to `default_dir`.
    pub fn from_env(default_dir: &Path) -> Self {
        if let Ok(program) = std::env::var("LECTRA_WORKER_PROGRAM") {
            let args = std::env::var("LECTRA_WORKER_ARGS")
                .map(|a| a.split_whitespace().map(String::from).collect())
                .unwrap_or_default();
            return Self {
                program,
                args,
                cwd: None,
                env: vec![("PYTHONUNBUFFERED".into(), "1".into())],
                request_timeout_ms: 120_000,
                max_restarts: 3,
            };
        }
        let dir = std::env::var("LECTRA_WORKER_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|_| default_dir.to_path_buf());
        Self::uv_project(&dir)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkerState {
    NotStarted,
    Running,
    Crashed,
    Unavailable,
    Stopped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerStatus {
    pub state: WorkerState,
    pub pid: Option<u32>,
    pub restarts: u32,
    pub last_error: Option<String>,
    pub last_stderr: Option<String>,
}

#[derive(Debug, Error)]
pub enum WorkerError {
    #[error("worker unavailable: {0}")]
    Unavailable(String),
    #[error("worker crashed: {0}")]
    Crashed(String),
    #[error("worker timed out after {0:?}")]
    Timeout(Duration),
    #[error("worker protocol error: {0}")]
    Protocol(String),
    #[error("worker denied request by policy: {0}")]
    PolicyDenied(String),
    #[error("worker error {code}: {message}")]
    Remote { code: String, message: String },
}

struct RunningWorker {
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<String>,
}

pub struct WorkerBridge {
    config: WorkerConfig,
    proc: Option<RunningWorker>,
    state: WorkerState,
    restarts: u32,
    last_error: Option<String>,
    last_stderr: Arc<Mutex<Option<String>>>,
    next_id: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WorkerHealth {
    #[serde(default)]
    pub asr_runtime: Option<String>,
    #[serde(default)]
    pub llm_provider: Option<String>,
    #[serde(default)]
    pub embedding_model: Option<String>,
    #[serde(default)]
    pub asr_adapters: Value,
    #[serde(default)]
    pub offline: Option<bool>,
    /// Models with a `model.json` manifest under `LECTRA_MODELS_DIR` (worker >= 0.3).
    #[serde(default)]
    pub installed_models: Value,
    #[serde(default)]
    pub models_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscribeParams {
    pub session_id: String,
    pub audio_path: String,
    pub model_id: String,
    pub language: String,
    pub mode: String,
    pub chunk_offset_ms: i64,
    /// When false (default for real sessions) the worker refuses to emit placeholder text if the
    /// requested ASR runtime/weights are not installed.
    pub allow_fallback: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TranscribeOutput {
    pub revision: TranscriptRevision,
    pub adapter: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmbedOutput {
    pub model_id: String,
    pub vectors: Vec<Vec<f32>>,
}

impl WorkerBridge {
    pub fn new(config: WorkerConfig) -> Self {
        Self {
            config,
            proc: None,
            state: WorkerState::NotStarted,
            restarts: 0,
            last_error: None,
            last_stderr: Arc::new(Mutex::new(None)),
            next_id: 1,
        }
    }

    pub fn config(&self) -> &WorkerConfig {
        &self.config
    }

    /// Current status; also detects a worker that exited while idle.
    pub fn status(&mut self) -> WorkerStatus {
        self.poll_exit();
        WorkerStatus {
            state: self.state,
            pid: self.proc.as_ref().map(|p| p.child.id()),
            restarts: self.restarts,
            last_error: self.last_error.clone(),
            last_stderr: self.last_stderr.lock().map(|g| g.clone()).unwrap_or(None),
        }
    }

    /// Clear crash bookkeeping so the worker can be started again (user "retry" action).
    pub fn reset(&mut self) {
        self.shutdown();
        self.restarts = 0;
        self.last_error = None;
        self.state = WorkerState::NotStarted;
    }

    fn poll_exit(&mut self) {
        let exited = match self.proc.as_mut() {
            Some(p) => match p.child.try_wait() {
                Ok(Some(status)) => Some(format!("worker exited with {}", status)),
                Ok(None) => None,
                Err(e) => Some(format!("worker wait failed: {}", e)),
            },
            None => None,
        };
        if let Some(reason) = exited {
            self.mark_crashed(reason);
        }
    }

    fn mark_crashed(&mut self, reason: String) {
        if let Some(mut p) = self.proc.take() {
            let _ = p.child.kill();
            let _ = p.child.wait();
        }
        self.state = WorkerState::Crashed;
        self.last_error = Some(redact_log_message(&reason));
    }

    fn spawn(&mut self) -> Result<(), WorkerError> {
        let mut cmd = Command::new(&self.config.program);
        cmd.args(&self.config.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(cwd) = &self.config.cwd {
            cmd.current_dir(cwd);
        }
        for (k, v) in &self.config.env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().map_err(|e| {
            let msg = format!("failed to start '{}': {}", self.config.program, e);
            self.state = WorkerState::Unavailable;
            self.last_error = Some(msg.clone());
            WorkerError::Unavailable(msg)
        })?;

        let stdin = child.stdin.take().ok_or_else(|| WorkerError::Protocol("no stdin".into()))?;
        let stdout = child.stdout.take().ok_or_else(|| WorkerError::Protocol("no stdout".into()))?;
        let (tx, rx) = mpsc::channel::<String>();
        thread::Builder::new()
            .name("lectra-worker-stdout".into())
            .spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    match line {
                        Ok(l) => {
                            if tx.send(l).is_err() {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
            })
            .map_err(|e| WorkerError::Unavailable(e.to_string()))?;

        if let Some(stderr) = child.stderr.take() {
            let sink = Arc::clone(&self.last_stderr);
            let _ = thread::Builder::new()
                .name("lectra-worker-stderr".into())
                .spawn(move || {
                    for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                        if line.trim().is_empty() {
                            continue;
                        }
                        // Never retain transcript-sized content or secrets from worker logs.
                        let short: String = line.chars().take(240).collect();
                        if let Ok(mut g) = sink.lock() {
                            *g = Some(redact_log_message(&short));
                        }
                    }
                });
        }

        self.proc = Some(RunningWorker { child, stdin, rx });
        self.state = WorkerState::Running;
        Ok(())
    }

    fn ensure_started(&mut self) -> Result<(), WorkerError> {
        self.poll_exit();
        match self.state {
            WorkerState::Running if self.proc.is_some() => Ok(()),
            WorkerState::NotStarted | WorkerState::Stopped => self.spawn(),
            WorkerState::Crashed | WorkerState::Unavailable | WorkerState::Running => {
                if self.restarts >= self.config.max_restarts {
                    self.state = WorkerState::Unavailable;
                    return Err(WorkerError::Unavailable(format!(
                        "restart limit ({}) reached; last error: {}",
                        self.config.max_restarts,
                        self.last_error.clone().unwrap_or_default()
                    )));
                }
                self.restarts += 1;
                self.spawn()
            }
        }
    }

    /// Send one JSON-lines request and wait for the matching response.
    pub fn call(&mut self, method: &str, params: Value) -> Result<Value, WorkerError> {
        self.ensure_started()?;
        let id = format!("req-{}", self.next_id);
        self.next_id += 1;
        let line = serde_json::to_string(&json!({"id": id, "method": method, "params": params}))
            .map_err(|e| WorkerError::Protocol(e.to_string()))?;
        let timeout = Duration::from_millis(self.config.request_timeout_ms);

        let write_res = {
            let p = self.proc.as_mut().expect("worker running after ensure_started");
            p.stdin
                .write_all(line.as_bytes())
                .and_then(|_| p.stdin.write_all(b"\n"))
                .and_then(|_| p.stdin.flush())
        };
        if let Err(e) = write_res {
            let reason = format!("write to worker failed: {}", e);
            self.mark_crashed(reason.clone());
            return Err(WorkerError::Crashed(reason));
        }

        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let recv = self.proc.as_ref().expect("worker running").rx.recv_timeout(remaining);
            match recv {
                Ok(raw) => {
                    let Ok(resp) = serde_json::from_str::<Value>(&raw) else {
                        // Non-JSON noise on stdout (e.g. a stray print) is skipped, not fatal.
                        continue;
                    };
                    if resp.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                        continue; // stale response from a previously timed-out request
                    }
                    return Self::decode(resp);
                }
                Err(RecvTimeoutError::Timeout) => {
                    self.mark_crashed(format!("request '{}' timed out", method));
                    return Err(WorkerError::Timeout(timeout));
                }
                Err(RecvTimeoutError::Disconnected) => {
                    let status = self
                        .proc
                        .as_mut()
                        .and_then(|p| p.child.wait().ok())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| "unknown status".into());
                    let reason = format!("worker exited during '{}' ({})", method, status);
                    self.mark_crashed(reason.clone());
                    return Err(WorkerError::Crashed(reason));
                }
            }
        }
    }

    fn decode(resp: Value) -> Result<Value, WorkerError> {
        if resp.get("ok").and_then(Value::as_bool) == Some(true) {
            let mut out = resp.get("result").cloned().unwrap_or(Value::Null);
            if let (Some(meta), Some(obj)) = (resp.get("meta"), out.as_object_mut()) {
                obj.insert("__meta".into(), meta.clone());
            }
            return Ok(out);
        }
        let code = resp
            .pointer("/error/code")
            .and_then(Value::as_str)
            .unwrap_or("WORKER_ERROR")
            .to_string();
        let message = redact_log_message(
            resp.pointer("/error/message").and_then(Value::as_str).unwrap_or(""),
        );
        if code == "POLICY_DENIED" {
            Err(WorkerError::PolicyDenied(message))
        } else {
            Err(WorkerError::Remote { code, message })
        }
    }

    pub fn health(&mut self) -> Result<WorkerHealth, WorkerError> {
        let v = self.call("health", json!({}))?;
        serde_json::from_value(v).map_err(|e| WorkerError::Protocol(e.to_string()))
    }

    pub fn transcribe(&mut self, p: &TranscribeParams) -> Result<TranscribeOutput, WorkerError> {
        let params = serde_json::to_value(p).map_err(|e| WorkerError::Protocol(e.to_string()))?;
        let mut v = self.call("transcribe", params)?;
        let adapter = v
            .as_object_mut()
            .and_then(|o| o.remove("__meta"))
            .and_then(|m| m.get("adapter").cloned())
            .unwrap_or(Value::Null);
        let revision: TranscriptRevision =
            serde_json::from_value(v).map_err(|e| WorkerError::Protocol(e.to_string()))?;
        Ok(TranscribeOutput { revision, adapter })
    }

    pub fn summarize(
        &mut self,
        revision: &TranscriptRevision,
        template_id: &str,
        policy: &SessionPolicy,
        is_cloud_provider: bool,
    ) -> Result<Summary, WorkerError> {
        let mut v = self.call(
            "summarize",
            json!({
                "session_id": revision.session_id,
                "revision": revision,
                "template_id": template_id,
                "policy": policy,
                "is_cloud_provider": is_cloud_provider,
            }),
        )?;
        if let Some(o) = v.as_object_mut() {
            o.remove("__meta");
        }
        serde_json::from_value(v).map_err(|e| WorkerError::Protocol(e.to_string()))
    }

    pub fn embed(&mut self, texts: &[String]) -> Result<EmbedOutput, WorkerError> {
        let mut v = self.call("embed", json!({ "texts": texts }))?;
        if let Some(o) = v.as_object_mut() {
            o.remove("__meta");
        }
        serde_json::from_value(v).map_err(|e| WorkerError::Protocol(e.to_string()))
    }

    pub fn shutdown(&mut self) {
        if let Some(mut p) = self.proc.take() {
            drop(p.stdin); // EOF -> worker's stdin loop ends gracefully
            let deadline = Instant::now() + Duration::from_millis(500);
            loop {
                match p.child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
                    _ => {
                        let _ = p.child.kill();
                        let _ = p.child.wait();
                        break;
                    }
                }
            }
            self.state = WorkerState::Stopped;
        }
    }
}

impl Drop for WorkerBridge {
    fn drop(&mut self) {
        self.shutdown();
    }
}
