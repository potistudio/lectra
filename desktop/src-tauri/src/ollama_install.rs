//! Install and start Ollama for local summaries, on the user's request (SPEC-01 §5).
//!
//! The official installer of a pinned release is downloaded from GitHub and checked against its
//! published size and SHA-256 before it runs:
//! - Windows: `OllamaSetup.exe` silent per-user install (`%LOCALAPPDATA%\Programs\Ollama`).
//! - macOS: `Ollama-darwin.zip` unpacked to `/Applications` (or `~/Applications`).
//! Afterwards the Ollama app is started and we wait until its local API answers.
//!
//! When Ollama is installed but not running, `ensure_running` starts its headless server
//! (`ollama serve`) as Lectra's own hidden child, so the user never has to open Ollama by hand.
//! That server is stopped when Lectra exits.

use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::crispasr_engine::ServerProcess;
use crate::model_manager::{AbortHandle, ModelDownloader};

pub const OLLAMA_VERSION: &str = "v0.40.21";

pub(crate) struct OllamaAsset {
    pub file_name: &'static str,
    pub bytes: u64,
    pub sha256: &'static str,
}

#[cfg(windows)]
const ASSET: Option<OllamaAsset> = Some(OllamaAsset {
    file_name: "OllamaSetup.exe",
    bytes: 2_027_628_024,
    sha256: "613c3d713a2b2e40a24782a96a36748260e147c847d7be2d38a1666752db5cd2",
});
#[cfg(target_os = "macos")]
const ASSET: Option<OllamaAsset> = Some(OllamaAsset {
    file_name: "Ollama-darwin.zip",
    bytes: 234_230_189,
    sha256: "b5e12ce96e2d391271a1561d03a486b91691e96fd32d232c20d638fcdb509077",
});
#[cfg(not(any(windows, target_os = "macos")))]
const ASSET: Option<OllamaAsset> = None;

const START_TIMEOUT: Duration = Duration::from_secs(90);
const SERVE_TIMEOUT: Duration = Duration::from_secs(20);

/// Ollama's own app (it runs the local server). `None` when Ollama is not installed.
pub fn installed_app() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA")?;
        let app = PathBuf::from(base).join("Programs").join("Ollama").join("ollama app.exe");
        app.is_file().then_some(app)
    }
    #[cfg(target_os = "macos")]
    {
        let mut candidates = vec![PathBuf::from("/Applications/Ollama.app")];
        if let Some(home) = std::env::var_os("HOME") {
            candidates.push(PathBuf::from(home).join("Applications/Ollama.app"));
        }
        candidates.into_iter().find(|p| p.is_dir())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        None
    }
}

/// The `ollama` CLI shipped inside the installed app (runs the API with `ollama serve`).
pub fn installed_cli() -> Option<PathBuf> {
    let app = installed_app()?;
    #[cfg(windows)]
    let cli = app.with_file_name("ollama.exe");
    #[cfg(not(windows))]
    let cli = app.join("Contents").join("Resources").join("ollama");
    cli.is_file().then_some(cli)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OllamaSetupState {
    Idle,
    Downloading,
    Installing,
    Starting,
    Done,
    Failed,
    Cancelled,
}

impl OllamaSetupState {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Downloading | Self::Installing | Self::Starting)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OllamaSetupStatus {
    pub state: OllamaSetupState,
    /// The Ollama app is on disk.
    pub installed: bool,
    /// Its local API answers.
    pub running: bool,
    /// This OS has an installer we can run.
    pub supported: bool,
    pub version: String,
    pub downloaded_bytes: u64,
    pub total_bytes: u64,
    pub error: Option<String>,
}

enum Failure {
    Failed(String),
    Cancelled,
}

struct Inner {
    state: OllamaSetupState,
    downloaded: u64,
    error: Option<String>,
    cancel: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}

pub type Reachable = Arc<dyn Fn() -> bool + Send + Sync>;

pub struct OllamaInstaller {
    tmp_dir: PathBuf,
    downloader: Arc<dyn ModelDownloader>,
    reachable: Reachable,
    inner: Mutex<Inner>,
    abort: Mutex<Option<AbortHandle>>,
    /// `host:port` the API is expected on (`OLLAMA_HOST` for a server we start).
    serve_host: String,
    server: Mutex<Option<ServerProcess>>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

impl OllamaInstaller {
    pub fn new(tmp_dir: PathBuf, downloader: Arc<dyn ModelDownloader>, reachable: Reachable, base_url: &str) -> Arc<Self> {
        let host = base_url.split_once("://").map_or(base_url, |(_, rest)| rest);
        let serve_host = host.split('/').next().unwrap_or_default().to_string();
        Arc::new(Self {
            serve_host,
            server: Mutex::new(None),
            tmp_dir,
            downloader,
            reachable,
            inner: Mutex::new(Inner {
                state: OllamaSetupState::Idle,
                downloaded: 0,
                error: None,
                cancel: Arc::new(AtomicBool::new(false)),
                handle: None,
            }),
            abort: Mutex::new(None),
        })
    }

    pub fn status(&self) -> OllamaSetupStatus {
        let (state, downloaded, error) = {
            let i = lock(&self.inner);
            (i.state, i.downloaded, i.error.clone())
        };
        OllamaSetupStatus {
            state,
            installed: installed_app().is_some(),
            running: (self.reachable)(),
            supported: ASSET.is_some(),
            version: OLLAMA_VERSION.into(),
            downloaded_bytes: downloaded,
            total_bytes: ASSET.as_ref().map_or(0, |a| a.bytes),
            error,
        }
    }

    /// Make sure the local API answers, starting a hidden `ollama serve` when Ollama is
    /// installed but not running. Returns whether the API answers.
    pub fn ensure_running(&self) -> bool {
        if (self.reachable)() {
            return true;
        }
        let Some(cli) = installed_cli() else { return false };
        {
            let mut server = lock(&self.server);
            if !server.as_mut().is_some_and(|s| !s.has_exited()) {
                let mut cmd = Command::new(&cli);
                cmd.arg("serve")
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null());
                if !self.serve_host.is_empty() {
                    cmd.env("OLLAMA_HOST", &self.serve_host);
                }
                match ServerProcess::spawn(&mut cmd) {
                    Ok(p) => *server = Some(p),
                    Err(e) => {
                        eprintln!("lectra: could not start ollama serve: {e}");
                        return false;
                    }
                }
            }
        }
        let started = Instant::now();
        while started.elapsed() < SERVE_TIMEOUT {
            if (self.reachable)() {
                return true;
            }
            if lock(&self.server).as_mut().is_none_or(|s| s.has_exited()) {
                // Lost a port race to another Ollama, or failed: the API may answer anyway.
                return (self.reachable)();
            }
            thread::sleep(Duration::from_millis(500));
        }
        false
    }

    /// Stop the `ollama serve` Lectra started (an Ollama the user opened is left alone).
    pub fn shutdown(&self) {
        lock(&self.server).take();
    }

    fn set(&self, state: OllamaSetupState) {
        lock(&self.inner).state = state;
    }

    /// Install (when missing) and start Ollama in the background. A setup already running is
    /// left alone.
    pub fn start(self: &Arc<Self>) -> Result<OllamaSetupStatus, String> {
        if ASSET.is_none() {
            return Err("この OS では Ollama を自動でインストールできません".into());
        }
        {
            let mut inner = lock(&self.inner);
            if inner.state.is_active() || inner.handle.as_ref().is_some_and(|h| !h.is_finished()) {
                drop(inner);
                return Ok(self.status());
            }
            inner.state = if installed_app().is_some() { OllamaSetupState::Starting } else { OllamaSetupState::Downloading };
            inner.downloaded = 0;
            inner.error = None;
            let cancel = Arc::new(AtomicBool::new(false));
            inner.cancel = cancel.clone();
            let me = Arc::clone(self);
            inner.handle = Some(thread::spawn(move || {
                let result = me.run(&cancel);
                let mut i = lock(&me.inner);
                match result {
                    Ok(()) => i.state = OllamaSetupState::Done,
                    Err(Failure::Cancelled) => i.state = OllamaSetupState::Cancelled,
                    Err(Failure::Failed(m)) => {
                        i.state = OllamaSetupState::Failed;
                        i.error = Some(crate::policy::redact_log_message(&m));
                    }
                }
            }));
        }
        Ok(self.status())
    }

    pub fn cancel(&self) -> OllamaSetupStatus {
        lock(&self.inner).cancel.store(true, Ordering::SeqCst);
        if let Some(abort) = lock(&self.abort).as_ref() {
            abort();
        }
        self.status()
    }

    fn run(&self, cancel: &AtomicBool) -> Result<(), Failure> {
        if (self.reachable)() {
            return Ok(());
        }
        let app = match installed_app() {
            Some(app) => app,
            None => {
                let asset = ASSET.as_ref().ok_or_else(|| Failure::Failed("unsupported OS".into()))?;
                fs::create_dir_all(&self.tmp_dir).map_err(|e| Failure::Failed(e.to_string()))?;
                let file = self.tmp_dir.join(format!("ollama-{}-{}", OLLAMA_VERSION, asset.file_name));
                let url = format!("https://github.com/ollama/ollama/releases/download/{}/{}", OLLAMA_VERSION, asset.file_name);
                let downloaded = self.download(&url, asset, &file, cancel);
                let installed = downloaded.and_then(|()| {
                    self.set(OllamaSetupState::Installing);
                    run_installer(&file)
                });
                let _ = fs::remove_file(&file);
                installed?;
                installed_app().ok_or_else(|| Failure::Failed("インストール後に Ollama が見つかりません".into()))?
            }
        };
        self.set(OllamaSetupState::Starting);
        launch(&app)?;
        let started = Instant::now();
        while started.elapsed() < START_TIMEOUT {
            if cancel.load(Ordering::SeqCst) {
                return Err(Failure::Cancelled);
            }
            if (self.reachable)() {
                return Ok(());
            }
            thread::sleep(Duration::from_secs(1));
        }
        Err(Failure::Failed("Ollama を起動しましたが応答がありません".into()))
    }

    fn download(&self, url: &str, asset: &OllamaAsset, dest: &Path, cancel: &AtomicBool) -> Result<(), Failure> {
        let mut body = self.downloader.open(url).map_err(|e| Failure::Failed(format!("Ollama のダウンロードに失敗しました: {e}")))?;
        *lock(&self.abort) = body.abort_handle();
        let result = (|| {
            if let Some(len) = body.content_length() {
                if len != asset.bytes {
                    return Err(Failure::Failed(format!("サイズが想定と違います（{len} / {} バイト）", asset.bytes)));
                }
            }
            let mut file = File::create(dest).map_err(|e| Failure::Failed(e.to_string()))?;
            let mut hasher = Sha256::new();
            let mut buf = vec![0u8; 1 << 20];
            let mut written = 0u64;
            loop {
                if cancel.load(Ordering::SeqCst) {
                    return Err(Failure::Cancelled);
                }
                let n = match body.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(e) if cancel.load(Ordering::SeqCst) => {
                        let _ = e;
                        return Err(Failure::Cancelled);
                    }
                    Err(e) => return Err(Failure::Failed(format!("ダウンロードが中断しました: {e}"))),
                };
                written += n as u64;
                if written > asset.bytes {
                    return Err(Failure::Failed("ファイルが想定より大きいため中止しました".into()));
                }
                file.write_all(&buf[..n]).map_err(|e| Failure::Failed(format!("書き込めません（空き容量不足？）: {e}")))?;
                hasher.update(&buf[..n]);
                lock(&self.inner).downloaded = written;
            }
            file.sync_all().map_err(|e| Failure::Failed(e.to_string()))?;
            if written != asset.bytes {
                return Err(Failure::Failed(format!("ダウンロードが途中で切れました（{written} / {} バイト）", asset.bytes)));
            }
            let sha = hex::encode(hasher.finalize());
            if sha != asset.sha256 {
                return Err(Failure::Failed("SHA-256 が公開値と一致しません。インストールを中止しました".into()));
            }
            Ok(())
        })();
        *lock(&self.abort) = None;
        result
    }
}

#[cfg(windows)]
fn run_installer(file: &Path) -> Result<(), Failure> {
    // Inno Setup: silent per-user install, no dialogs, no reboot.
    let status = Command::new(file)
        .args(["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/SP-"])
        .status()
        .map_err(|e| Failure::Failed(format!("インストーラを起動できません: {e}")))?;
    if !status.success() {
        return Err(Failure::Failed(format!("インストーラが失敗しました（{status}）")));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn run_installer(file: &Path) -> Result<(), Failure> {
    let system = Path::new("/Applications");
    let probe = system.join(".lectra-write-test");
    let target = if File::create(&probe).is_ok() {
        let _ = fs::remove_file(&probe);
        system.to_path_buf()
    } else {
        let home = std::env::var_os("HOME").ok_or_else(|| Failure::Failed("HOME is not set".into()))?;
        let dir = PathBuf::from(home).join("Applications");
        fs::create_dir_all(&dir).map_err(|e| Failure::Failed(e.to_string()))?;
        dir
    };
    let status = Command::new("/usr/bin/ditto")
        .args(["-x", "-k"])
        .arg(file)
        .arg(&target)
        .status()
        .map_err(|e| Failure::Failed(format!("展開できません: {e}")))?;
    if !status.success() {
        return Err(Failure::Failed(format!("展開に失敗しました（{status}）")));
    }
    Ok(())
}

#[cfg(not(any(windows, target_os = "macos")))]
fn run_installer(_file: &Path) -> Result<(), Failure> {
    Err(Failure::Failed("unsupported OS".into()))
}

fn launch(app: &Path) -> Result<(), Failure> {
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("/usr/bin/open");
    #[cfg(target_os = "macos")]
    cmd.arg(app);
    // Started by Explorer like a double-click: launched as Lectra's own child (a GUI process
    // without a console), Ollama's app never manages to bring up its console server.
    #[cfg(windows)]
    let mut cmd = Command::new(
        std::env::var_os("SystemRoot").map_or_else(|| PathBuf::from(r"C:\Windows"), PathBuf::from).join("explorer.exe"),
    );
    #[cfg(windows)]
    cmd.arg(app);
    #[cfg(not(any(windows, target_os = "macos")))]
    let mut cmd = Command::new(app);
    cmd.spawn().map(|_| ()).map_err(|e| Failure::Failed(format!("Ollama を起動できません: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model_manager::DownloadBody;

    struct Bytes(io::Cursor<Vec<u8>>);
    impl Read for Bytes {
        fn read(&mut self, b: &mut [u8]) -> io::Result<usize> {
            self.0.read(b)
        }
    }
    impl DownloadBody for Bytes {}
    struct Fixed(Vec<u8>);
    impl ModelDownloader for Fixed {
        fn open(&self, _url: &str) -> Result<Box<dyn DownloadBody>, String> {
            Ok(Box::new(Bytes(io::Cursor::new(self.0.clone()))))
        }
    }

    fn installer(data: &[u8], dir: &Path) -> Arc<OllamaInstaller> {
        OllamaInstaller::new(dir.to_path_buf(), Arc::new(Fixed(data.to_vec())), Arc::new(|| false), "http://127.0.0.1:11434")
    }

    #[test]
    fn download_is_rejected_unless_size_and_hash_match() {
        let dir = tempfile::tempdir().unwrap();
        let data = b"installer bytes".to_vec();
        let good = OllamaAsset { file_name: "x", bytes: data.len() as u64, sha256: "" };
        let sha = hex::encode(Sha256::digest(&data));
        let ok = OllamaAsset { sha256: Box::leak(sha.into_boxed_str()), ..good };
        let dest = dir.path().join("f");
        let inst = installer(&data, dir.path());
        assert!(inst.download("u", &ok, &dest, &AtomicBool::new(false)).is_ok());

        let bad_hash = OllamaAsset { file_name: "x", bytes: data.len() as u64, sha256: "00" };
        assert!(matches!(inst.download("u", &bad_hash, &dest, &AtomicBool::new(false)), Err(Failure::Failed(m)) if m.contains("SHA-256")));
        let short = OllamaAsset { file_name: "x", bytes: data.len() as u64 + 5, sha256: ok.sha256 };
        assert!(matches!(inst.download("u", &short, &dest, &AtomicBool::new(false)), Err(Failure::Failed(_))));
        assert!(matches!(inst.download("u", &ok, &dest, &AtomicBool::new(true)), Err(Failure::Cancelled)));
    }

    #[test]
    fn already_running_ollama_needs_no_setup() {
        let dir = tempfile::tempdir().unwrap();
        let inst = OllamaInstaller::new(dir.path().to_path_buf(), Arc::new(Fixed(vec![])), Arc::new(|| true), "http://127.0.0.1:11434");
        assert!(inst.ensure_running());
        assert!(inst.run(&AtomicBool::new(false)).is_ok());
        assert!(inst.status().running);
    }

    /// Needs Ollama installed and not running: `cargo test -- --ignored ollama_serve_live`.
    #[test]
    #[ignore]
    fn ollama_serve_live() {
        let dir = tempfile::tempdir().unwrap();
        let models = crate::model_manager::ModelManager::new(dir.path().join("m"), Arc::new(Fixed(vec![])));
        let probe = Arc::clone(&models);
        let reachable: Reachable = Arc::new(move || probe.ollama_reachable(Duration::from_millis(800)));
        assert!(!reachable(), "stop Ollama first");
        let inst = OllamaInstaller::new(dir.path().to_path_buf(), Arc::new(Fixed(vec![])), reachable.clone(), &models.ollama_base_url());
        assert!(inst.ensure_running());
        inst.shutdown();
        thread::sleep(Duration::from_secs(1));
        assert!(!reachable());
    }
}
