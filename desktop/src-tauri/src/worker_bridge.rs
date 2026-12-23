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

/// Well-known `uv` install locations. GUI apps started from Finder/Dock inherit a minimal
/// `PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`), so `uv` is searched explicitly (M6).
pub fn uv_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(p) = std::env::var("LECTRA_UV") {
        out.push(PathBuf::from(p));
    }
    let exe = if cfg!(windows) { "uv.exe" } else { "uv" };
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        let home = PathBuf::from(home);
        out.push(home.join(".local").join("bin").join(exe));
        out.push(home.join(".cargo").join("bin").join(exe));
    }
    if !cfg!(windows) {
        out.push(PathBuf::from("/opt/homebrew/bin/uv"));
        out.push(PathBuf::from("/usr/local/bin/uv"));
    }
    if let Some(path) = std::env::var_os("PATH") {
        out.extend(std::env::split_paths(&path).map(|d| d.join(exe)));
    }
    out
}

/// First existing `uv` binary, or plain `uv` (spawn then fails with a clear error).
pub fn find_uv() -> String {
    uv_candidates()
        .into_iter()
        .find(|p| p.is_file())
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| "uv".into())
}

/// `PATH` for the worker: the inherited one plus the usual user tool locations, so `uv` can
/// find managed Pythons even when the app was launched from Finder.
fn worker_path_env() -> String {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(&home).join(".local").join("bin"));
    }
    if !cfg!(windows) {
        dirs.push("/opt/homebrew/bin".into());
        dirs.push("/usr/local/bin".into());
    }
    if let Some(path) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path));
    }
    if !cfg!(windows) {
        for d in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
            dirs.push(d.into());
        }
    }
    let mut seen = std::collections::HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));
    std::env::join_paths(dirs)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

impl WorkerConfig {
    /// `uv run --project <worker_dir> python -m lectra_worker.main` (offline once synced).
    pub fn uv_project(worker_dir: &Path) -> Self {
        Self {
            program: find_uv(),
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
            env: vec![("PYTHONUNBUFFERED".into(), "1".into()), ("PATH".into(), worker_path_env())],
            request_timeout_ms: 120_000,
            max_restarts: 3,
        }
    }

    /// Like `uv_project`, but the virtualenv lives in `<venv_dir>` (normally
    /// `<app_data_dir>/worker-venv`) via `UV_PROJECT_ENVIRONMENT`, so uv never tries to create
    /// `.venv` inside a read-only `.app` bundle or the source tree.
    pub fn uv_project_with_venv(worker_dir: &Path, venv_dir: &Path) -> Self {
        let mut cfg = Self::uv_project(worker_dir);
        cfg.env.push(("UV_PROJECT_ENVIRONMENT".into(), venv_dir.to_string_lossy().into_owned()));
        cfg
    }

    /// Run the packaged worker directly from Lectra's persistent environment.
    pub fn bundled(worker_dir: &Path, app_dir: &Path) -> Self {
        let pythonpath = std::env::join_paths([worker_dir.join("src"), worker_dir.join("vendor")])
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        Self {
            program: crate::python_runtime::python(app_dir, false).to_string_lossy().into_owned(),
            args: vec!["-s".into(), "-P".into(), "-m".into(), "lectra_worker.main".into()],
            cwd: Some(app_dir.to_path_buf()),
            env: vec![
                ("PYTHONUNBUFFERED".into(), "1".into()),
                ("PYTHONDONTWRITEBYTECODE".into(), "1".into()),
                ("PYTHONPATH".into(), pythonpath),
            ],
            request_timeout_ms: 120_000,
            max_restarts: 3,
        }
    }

    /// Resolve the worker launch for the app: env overrides first, then the bundled layout
    /// (if `worker_dir/vendor` exists), else the `uv` project at `worker_dir`.
    pub fn for_app(worker_dir: &Path, app_data_dir: &Path) -> Self {
        let venv = app_data_dir.join("worker-venv");
        if std::env::var("LECTRA_WORKER_PROGRAM").is_ok() {
            return Self::from_env(worker_dir);
        }
        let dir = std::env::var("LECTRA_WORKER_DIR").map(PathBuf::from).unwrap_or_else(|_| worker_dir.to_path_buf());
        if dir.join("vendor").join("lectra_core").is_dir() {
            Self::bundled(&dir, app_data_dir)
        } else {
            Self::uv_project_with_venv(&dir, &venv)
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

impl WorkerError {
    pub(crate) fn is_tools_unsupported(&self) -> bool {
        matches!(self, Self::Remote { code, .. } if code == "TOOLS_UNSUPPORTED")
    }
}

/// Runs a tool the model asked for: (name, arguments) -> `{"content", "refs"}`.
pub(crate) type ToolHandler<'a> = dyn FnMut(&str, &Value) -> Value + 'a;

struct RunningWorker {
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<String>,
}

/// Kill the worker and every process it spawned (M7). On Unix the worker is the leader of its
/// own process group, so `uv` → `python` → library subprocesses are never orphaned.
fn kill_process_tree(child: &mut Child) {
    #[cfg(unix)]
    {
        let pgid = child.id() as libc::pid_t;
        if pgid > 0 {
            // SAFETY: plain syscall; a negative pid targets the process group we created.
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// After a graceful exit of the leader, sweep any stragglers left in its process group.
fn kill_process_group_only(child: &Child) {
    #[cfg(unix)]
    {
        let pgid = child.id() as libc::pid_t;
        if pgid > 0 {
            // SAFETY: see `kill_process_tree`.
            unsafe {
                libc::kill(-pgid, libc::SIGKILL);
            }
        }
    }
    #[cfg(not(unix))]
    let _ = child;
}

pub struct WorkerBridge {
    config: WorkerConfig,
    proc: Option<RunningWorker>,
    state: WorkerState,
    restarts: u32,
    last_error: Option<String>,
    last_stderr: Arc<Mutex<Option<String>>>,
    next_id: u64,
    /// (provider, epoch seconds) of recent cloud requests. Kept here because the worker is
    /// restarted whenever an answer is stopped.
    cloud_requests: Vec<(String, f64)>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WorkerHealth {
    #[serde(default)]
    pub llm_provider: Option<String>,
    #[serde(default)]
    pub embedding_model: Option<String>,
    #[serde(default)]
    pub offline: Option<bool>,
    /// Models with a `model.json` manifest under `LECTRA_MODELS_DIR` (worker >= 0.3).
    #[serde(default)]
    pub installed_models: Value,
    #[serde(default)]
    pub models_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EmbedOutput {
    pub model_id: String,
    pub vectors: Vec<Vec<f32>>,
}

const LLM_SUMMARY_TIMEOUT_MS: u64 = 30 * 60 * 1000;

/// Which summarizer the worker runs. `api_key` is only ever sent over the worker's stdin pipe;
/// it has no `Debug` impl so it cannot end up in a log line.
#[derive(Clone)]
pub struct SummaryTarget {
    /// `local-extractive` | `llamacpp` (built-in) | `openai` | `anthropic` | `gemini` | `openrouter` | `cerebras` | `custom`.
    pub provider: String,
    pub model_id: Option<String>,
    /// Loopback URL of the local server (`llamacpp`) or the user's endpoint (`custom`).
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    /// Requests per minute the provider accepts (`None`: no known limit).
    pub requests_per_minute: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnswerPassage {
    /// `C1`, `C2`, ... (the model cites these).
    #[serde(rename = "ref")]
    pub reference: String,
    pub label: String,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnswerOutput {
    pub answer: String,
    #[serde(default)]
    pub cited: Vec<String>,
    pub provider: String,
    pub model_id: String,
    #[serde(default)]
    pub thinking: Option<String>,
    #[serde(default)]
    pub usage: Option<TokenUsage>,
}

/// Tokens reported by the provider, over all requests made for one answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

const LLM_ANSWER_TIMEOUT_MS: u64 = 10 * 60 * 1000;

impl SummaryTarget {
    pub const EXTRACTIVE: &'static str = "local-extractive";
    pub const BUILTIN: &'static str = "llamacpp";

    /// Model / URL / key fields of a worker request.
    fn add_to(&self, params: &mut Value) {
        if let Some(o) = params.as_object_mut() {
            if let Some(m) = &self.model_id {
                o.insert("model_id".into(), json!(m));
            }
            if let Some(u) = &self.base_url {
                o.insert("base_url".into(), json!(u));
            }
            if let Some(k) = &self.api_key {
                o.insert("api_key".into(), json!(k));
            }
        }
    }

    pub fn extractive() -> Self {
        Self { provider: Self::EXTRACTIVE.into(), model_id: None, base_url: None, api_key: None, requests_per_minute: None }
    }

    pub fn is_cloud(&self) -> bool {
        crate::settings::CLOUD_PROVIDERS.contains(&self.provider.as_str())
    }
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
            cloud_requests: vec![],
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
            kill_process_tree(&mut p.child);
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
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        // No console window for uv/python (see the curl spawn in model_manager.rs).
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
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
        let program = Path::new(&self.config.program);
        if self.config.cwd.as_ref().is_some_and(|dir| crate::python_runtime::python(dir, false) == program)
            && !program.is_file()
        {
            return Err(WorkerError::Unavailable("LECTRA_RUNTIME_MISSING".into()));
        }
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
        let timeout = Duration::from_millis(self.config.request_timeout_ms);
        self.call_with_timeout(method, params, timeout)
    }

    fn call_with_timeout(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value, WorkerError> {
        self.call_with_events(method, params, timeout, &mut |_| {})
    }

    /// Like `call`, but `{"id", "event": "progress", "data"}` lines of this request are handed to
    /// `on_event` (live generation progress) until the response arrives.
    pub(crate) fn call_with_events(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
        on_event: &mut dyn FnMut(&Value),
    ) -> Result<Value, WorkerError> {
        self.call_cancellable(method, params, timeout, on_event, None, None)
    }

    /// `call_with_events` that kills the worker as soon as `cancel` is set.
    pub(crate) fn call_until_cancelled(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
        on_event: &mut dyn FnMut(&Value),
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<Value, WorkerError> {
        self.call_cancellable(method, params, timeout, on_event, Some(cancel), None)
    }

    /// Provider fields of a request, with what is needed to respect its rate limit.
    fn add_target(&self, params: &mut Value, target: &SummaryTarget) {
        target.add_to(params);
        if target.is_cloud() {
            let recent: Vec<f64> =
                self.cloud_requests.iter().filter(|(p, _)| *p == target.provider).map(|(_, t)| *t).collect();
            params["rate_limit"] = json!({"per_minute": target.requests_per_minute, "recent": recent});
        }
    }

    fn write_line(&mut self, message: &Value) -> Result<(), WorkerError> {
        let line = serde_json::to_string(message).map_err(|e| WorkerError::Protocol(e.to_string()))?;
        let write_res = {
            let p = self.proc.as_mut().expect("worker running");
            p.stdin
                .write_all(line.as_bytes())
                .and_then(|_| p.stdin.write_all(b"\n"))
                .and_then(|_| p.stdin.flush())
        };
        write_res.map_err(|e| {
            let reason = format!("write to worker failed: {}", e);
            self.mark_crashed(reason.clone());
            WorkerError::Crashed(reason)
        })
    }

    fn call_cancellable(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
        on_event: &mut dyn FnMut(&Value),
        cancel: Option<&std::sync::atomic::AtomicBool>,
        mut on_tool: Option<&mut ToolHandler<'_>>,
    ) -> Result<Value, WorkerError> {
        let cancelled = || cancel.is_some_and(|c| c.load(std::sync::atomic::Ordering::Relaxed));
        if cancelled() {
            return Err(WorkerError::Crashed("cancelled".into()));
        }
        self.ensure_started()?;
        let id = format!("req-{}", self.next_id);
        self.next_id += 1;
        self.write_line(&json!({"id": id, "method": method, "params": params}))?;

        let deadline = Instant::now() + timeout;
        loop {
            if cancelled() {
                self.reset();
                return Err(WorkerError::Crashed("cancelled".into()));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            let recv = self
                .proc
                .as_ref()
                .expect("worker running")
                .rx
                .recv_timeout(remaining.min(Duration::from_millis(100)));
            match recv {
                Ok(raw) => {
                    let Ok(resp) = serde_json::from_str::<Value>(&raw) else {
                        // Non-JSON noise on stdout (e.g. a stray print) is skipped, not fatal.
                        continue;
                    };
                    if resp.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                        continue; // stale response from a previously timed-out request
                    }
                    if resp.get("event").and_then(Value::as_str) == Some("request_sent") {
                        if let (Some(provider), Some(at)) = (
                            resp.pointer("/data/provider").and_then(Value::as_str),
                            resp.pointer("/data/at").and_then(Value::as_f64),
                        ) {
                            self.cloud_requests.retain(|(_, t)| at - t < 120.0);
                            self.cloud_requests.push((provider.to_string(), at));
                        }
                        continue;
                    }
                    if resp.get("event").and_then(Value::as_str) == Some("tool_call") {
                        let result = match on_tool.as_mut() {
                            Some(run) => run(
                                resp.pointer("/data/name").and_then(Value::as_str).unwrap_or_default(),
                                resp.pointer("/data/arguments").unwrap_or(&Value::Null),
                            ),
                            None => json!({"content": "このツールは使えません。", "refs": []}),
                        };
                        self.write_line(&json!({"id": id, "tool_result": result}))?;
                        continue;
                    }
                    if resp.get("event").is_some() {
                        if let Some(data) = resp.get("data") {
                            on_event(data);
                        }
                        continue;
                    }
                    return Self::decode(resp);
                }
                Err(RecvTimeoutError::Timeout) if Instant::now() < deadline => continue,
                Err(RecvTimeoutError::Timeout) => {
                    self.mark_crashed(format!("request '{}' timed out", method));
                    return Err(WorkerError::Timeout(timeout));
                }
                Err(RecvTimeoutError::Disconnected) => {
                    let status = self
                        .proc
                        .as_mut()
                        .and_then(|p| {
                            // stdout closed: the process is exiting; give it a moment to report.
                            let until = Instant::now() + Duration::from_millis(500);
                            loop {
                                match p.child.try_wait() {
                                    Ok(Some(st)) => return Some(st),
                                    Ok(None) if Instant::now() < until => thread::sleep(Duration::from_millis(10)),
                                    _ => return None,
                                }
                            }
                        })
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

    pub fn summarize(
        &mut self,
        revision: &TranscriptRevision,
        template_id: &str,
        custom_prompt: Option<&str>,
        policy: &SessionPolicy,
        target: &SummaryTarget,
    ) -> Result<Summary, WorkerError> {
        self.summarize_with_progress(revision, template_id, custom_prompt, policy, target, None, &mut |_| {})
    }

    /// `summarize` with live progress (stage, generated text, thinking) from the worker.
    pub fn summarize_with_progress(
        &mut self,
        revision: &TranscriptRevision,
        template_id: &str,
        custom_prompt: Option<&str>,
        policy: &SessionPolicy,
        target: &SummaryTarget,
        cancel: Option<&std::sync::atomic::AtomicBool>,
        on_progress: &mut dyn FnMut(&Value),
    ) -> Result<Summary, WorkerError> {
        let mut params = json!({
            "session_id": revision.session_id,
            "revision": revision,
            "template_id": template_id,
            "custom_prompt": custom_prompt,
            "policy": policy,
            "provider": target.provider,
            "is_cloud_provider": target.is_cloud(),
        });
        self.add_target(&mut params, target);
        // A local LLM on a long lecture takes minutes (several parts plus a merge pass).
        let timeout = if target.provider == SummaryTarget::EXTRACTIVE {
            Duration::from_millis(self.config.request_timeout_ms)
        } else {
            Duration::from_millis(self.config.request_timeout_ms.max(LLM_SUMMARY_TIMEOUT_MS))
        };
        let mut v = self.call_cancellable("summarize", params, timeout, on_progress, cancel, None)?;
        if let Some(o) = v.as_object_mut() {
            o.remove("__meta");
        }
        serde_json::from_value(v).map_err(|e| WorkerError::Protocol(e.to_string()))
    }

    /// Answer a question from numbered passages (RAG chat). Requires an LLM target; the cloud
    /// policy is checked by the caller and again by the worker.
    pub fn answer(
        &mut self,
        question: &str,
        passages: &[AnswerPassage],
        policy: &SessionPolicy,
        target: &SummaryTarget,
        history: &[Value],
        cancel: Option<&std::sync::atomic::AtomicBool>,
        on_progress: &mut dyn FnMut(&Value),
    ) -> Result<AnswerOutput, WorkerError> {
        let params = json!({"question": question, "history": history, "passages": passages});
        self.call_answer(params, policy, target, cancel, on_progress, None)
    }

    /// Answer a question with a cloud model that looks things up through `tools`; each call is
    /// run by `on_tool` while the request is open. Fails with `TOOLS_UNSUPPORTED` (see
    /// `WorkerError::is_tools_unsupported`) when the model cannot call tools.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn answer_with_tools(
        &mut self,
        question: &str,
        tools: &Value,
        live_passages: Option<&[AnswerPassage]>,
        policy: &SessionPolicy,
        target: &SummaryTarget,
        history: &[Value],
        cancel: Option<&std::sync::atomic::AtomicBool>,
        on_progress: &mut dyn FnMut(&Value),
        on_tool: &mut ToolHandler<'_>,
    ) -> Result<AnswerOutput, WorkerError> {
        let mut params = json!({"question": question, "history": history, "tools": tools});
        // A question about the recording in progress: the model starts from its newest text.
        if let Some(passages) = live_passages {
            params["live"] = json!(true);
            params["passages"] = json!(passages);
        }
        self.call_answer(params, policy, target, cancel, on_progress, Some(on_tool))
    }

    fn call_answer(
        &mut self,
        mut params: Value,
        policy: &SessionPolicy,
        target: &SummaryTarget,
        cancel: Option<&std::sync::atomic::AtomicBool>,
        on_progress: &mut dyn FnMut(&Value),
        on_tool: Option<&mut ToolHandler<'_>>,
    ) -> Result<AnswerOutput, WorkerError> {
        params["policy"] = json!(policy);
        params["provider"] = json!(target.provider);
        params["is_cloud_provider"] = json!(target.is_cloud());
        self.add_target(&mut params, target);
        let timeout = Duration::from_millis(self.config.request_timeout_ms.max(LLM_ANSWER_TIMEOUT_MS));
        let mut v = self.call_cancellable("answer", params, timeout, on_progress, cancel, on_tool)?;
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
                    Ok(Some(_)) => {
                        kill_process_group_only(&p.child);
                        break;
                    }
                    Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(20)),
                    _ => {
                        kill_process_tree(&mut p.child);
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
