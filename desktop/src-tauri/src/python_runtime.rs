//! Provision isolated Python environments only on explicit setup / model download.
use crate::asr_runtime::{hidden_command, run_with_timeout};
use crate::commands::{blocking, lock};
use crate::model_manager::{sha256_file, system_tool, HttpDownloader, ModelDownloader};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};

#[cfg(windows)]
const UV: (&str, &str) = (
    "https://files.pythonhosted.org/packages/11/0b/50e13ebc1eedb36d88524b7740f78351be33213073e3faf81ac8925d0c6e/uv-0.9.18-py3-none-win_amd64.whl",
    "c82b0e2e36b33e2146fba5f0ae6906b9679b3b5fe6a712e5d624e45e441e58e9",
);
#[cfg(not(windows))]
const UV: (&str, &str) = (
    "https://files.pythonhosted.org/packages/b7/0b/9487d83adf5b7fd1e20ced33f78adf84cb18239c3d7e91f224cedba46c08/uv-0.9.18-py3-none-macosx_11_0_arm64.whl",
    "cf33f4146fd97e94cdebe6afc5122208eea8c55b65ca4127f5a5643c9717c8b8",
);

fn root(app: &Path, moon: bool) -> PathBuf {
    app.join(if moon {
        "moonshine-python-v1"
    } else {
        "worker-python-v1"
    })
}

pub fn python(app: &Path, moon: bool) -> PathBuf {
    root(app, moon).join(if cfg!(windows) {
        "env/Scripts/python.exe"
    } else {
        "env/bin/python"
    })
}

fn run(cmd: &mut Command) -> Result<(), String> {
    let out = run_with_timeout(cmd, Duration::from_secs(600))?;
    if out.success {
        Ok(())
    } else {
        Err(out.stderr.trim().to_owned())
    }
}

fn install(app: &Path, moon: bool, progress: impl Fn(u8)) -> Result<(), String> {
    let dir = root(app, moon);
    let io = |e: std::io::Error| e.to_string();
    fs::create_dir_all(&dir).map_err(io)?;
    let tmp = tempfile::tempdir_in(&dir).map_err(io)?;
    let archive = tmp.path().join("uv.whl");
    progress(0);
    let mut body = HttpDownloader {
        max_filesize_bytes: 40_000_000,
        ..Default::default()
    }
    .open(UV.0)?;
    std::io::copy(&mut body, &mut fs::File::create(&archive).map_err(io)?).map_err(io)?;
    if sha256_file(&archive).map_err(io)?.0 != UV.1 {
        return Err("uv SHA-256 mismatch".into());
    }
    let exe = if cfg!(windows) { "uv.exe" } else { "uv" };
    run(hidden_command(system_tool("tar"))
        .arg("-xf")
        .arg(&archive)
        .arg("-C")
        .arg(tmp.path())
        .args(["--strip-components", "2"])
        .arg(format!("uv-0.9.18.data/scripts/{exe}")))?;
    let uv = || {
        let mut cmd = hidden_command(tmp.path().join(exe));
        cmd.current_dir(tmp.path())
            .env("UV_PYTHON_INSTALL_DIR", dir.join("python"))
            .args(["--no-config", "--no-cache"]);
        cmd
    };
    progress(1);
    if dir.join("python").exists() {
        run(uv().args([
            "python",
            "install",
            "3.12.12",
            "--no-bin",
            "--no-registry",
            "--reinstall",
        ]))?;
    }
    run(uv()
        .args([
            "venv",
            "--managed-python",
            "--python",
            "3.12.12",
            "--allow-existing",
        ])
        .arg(dir.join("env")))?;
    progress(2);
    let requirements = if moon {
        include_str!("moonshine-requirements.txt")
    } else {
        include_str!("worker-requirements.txt")
    };
    let file = tmp.path().join("requirements.txt");
    fs::write(&file, requirements).map_err(io)?;
    let interpreter = python(app, moon);
    run(uv()
        .args(["pip", "install", "--python"])
        .arg(&interpreter)
        .args([
            "--require-hashes",
            "--only-binary",
            ":all:",
            "--reinstall",
            "-r",
        ])
        .arg(file))?;
    progress(3);
    run(hidden_command(interpreter).args([
        "-I",
        "-c",
        if moon {
            "import moonshine_voice"
        } else {
            "import pydantic"
        },
    ]))?;
    if moon {
        fs::write(dir.join("ready"), requirements).map_err(io)?;
    }
    Ok(())
}

pub fn moonshine_installed(app: &Path) -> bool {
    python(app, true).is_file()
        && fs::read_to_string(root(app, true).join("ready"))
            .as_deref()
            .ok()
            == Some(include_str!("moonshine-requirements.txt"))
}

pub fn ensure_moonshine(app: &Path) -> Result<(), String> {
    static INSTALL: Mutex<()> = Mutex::new(());
    let _guard = lock(&INSTALL);
    if moonshine_installed(app)
        && run(hidden_command(python(app, true)).args(["-I", "-c", "import moonshine_voice"]))
            .is_ok()
    {
        return Ok(());
    }
    install(app, true, |_| {})
}

#[tauri::command]
pub async fn install_python_runtime(
    app: tauri::AppHandle,
    progress: tauri::ipc::Channel<u8>,
) -> Result<(), String> {
    blocking(app, move |s| {
        let mut worker = lock(&s.worker);
        worker.reset();
        install(&s.app_dir, false, |stage| {
            let _ = progress.send(stage);
        })?;
        worker.health().map(|_| ()).map_err(|e| e.to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn packaged_worker_never_uses_path_or_uv_cache() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path();
        let worker = app.join("worker");
        fs::create_dir_all(worker.join("vendor/lectra_core")).unwrap();
        let config = crate::worker_bridge::WorkerConfig::for_app(&worker, app);
        assert_eq!(Path::new(&config.program), python(app, false));
        let mut bridge = crate::worker_bridge::WorkerBridge::new(config);
        for _ in 0..5 {
            assert!(bridge
                .health()
                .unwrap_err()
                .to_string()
                .contains("LECTRA_RUNTIME_MISSING"));
        }
        assert_eq!(bridge.status().restarts, 0);
        assert!(!moonshine_installed(app));
        assert_ne!(python(app, true), python(app, false));
    }

    #[test]
    #[ignore = "downloads Python and wheels into a temporary directory"]
    fn provision_and_repair() {
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path();
        install(app, false, |_| {}).unwrap();
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../worker");
        let mut config = crate::worker_bridge::WorkerConfig::bundled(&src, app);
        config
            .env
            .iter_mut()
            .find(|(key, _)| key == "PYTHONPATH")
            .unwrap()
            .1 = std::env::join_paths([src.join("src"), src.join("../../shared/python/src")])
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let mut bridge = crate::worker_bridge::WorkerBridge::new(config);
        bridge.health().unwrap();
        bridge.reset();
        install(app, false, |_| {}).unwrap();
        bridge.health().unwrap();
        ensure_moonshine(app).unwrap();
        assert!(moonshine_installed(app));
    }
}
