//! CrispASR runtime tests (DESIGN-crispasr §2). Network only in `#[ignore]` tests.

use crate::asr_runtime::*;
use crate::model_manager::{DownloadBody, HttpDownloader, ModelDownloader};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::thread;
use std::time::Duration;
use tempfile::tempdir;

const WAIT: Duration = Duration::from_secs(30);

// ---------------------------------------------------------------- catalog

#[test]
fn catalog_pins_release_assets_from_design_doc() {
    let expect = [
        ("windows-cuda13", "crispasr-windows-x86_64-cuda13.zip", 615_137_224u64, "c56e764c772b24c788214020f56d28d389b1bf7da3e5dd95258678cbe0f9f600"),
        ("windows-vulkan", "crispasr-windows-x86_64-vulkan.zip", 38_167_471, "cdace76940ead94b0a44eae2ab36123dd8705f493f6003ac7e82e88cb0796c11"),
        ("windows-cpu", "crispasr-windows-x86_64-cpu.zip", 9_989_655, "f106a1a8a776df11e1515008fde40eb0543f277872068ae2bd97657ebbf92de9"),
        ("macos-arm64", "crispasr-macos-arm64.tar.gz", 19_351_862, "9808020c023e9f4de48295c36424a4e26e354e247de555ab888cf40ceafac7a1"),
        ("macos-x86_64", "crispasr-macos-x86_64.tar.gz", 19_944_119, "ca6f608bb2d97ddae27e04e903469410c590ace2b731d9183ad8db0a63940d6a"),
        ("linux-cuda13", "crispasr-linux-x86_64-cuda13.tar.gz", 233_064_256, "11e6eb147179ec49028dd99406ad32f23126c13365625af0e0425faf5a7926b7"),
        ("linux-vulkan", "crispasr-linux-x86_64-vulkan.tar.gz", 73_202_061, "abc22c8562ec3143c49c9fae9997d9a97efc259e81a971311fdd79452c9553f0"),
        ("linux-cpu", "crispasr-linux-x86_64.tar.gz", 45_837_612, "aae26dc8092ebd81e37665baef6ddd8f8b405d3f5223d8a6c35b19fcebe59baf"),
        ("linux-arm64", "crispasr-linux-arm64.tar.gz", 30_815_045, "fa9369b77fa5bbe5f5c3610d6767bef5cf286c6eeb70ed97202f9f3024f7f2a6"),
    ];
    for (id, file, bytes, sha) in expect {
        let v = RuntimeVariant::from_id(id).unwrap();
        assert_eq!(v.id(), id);
        let a = v.asset();
        assert_eq!((a.file_name, a.bytes, a.sha256), (file, bytes, sha), "{}", id);
        assert_eq!(v.download_url(), format!("https://github.com/CrispStrobe/CrispASR/releases/download/v0.8.58/{}", file));
        assert_eq!(serde_json::to_value(v).unwrap(), serde_json::json!(id));
    }
    assert!(RuntimeVariant::from_id("freebsd-cpu").is_err());
    for v in [RuntimeVariant::WindowsCpu, RuntimeVariant::MacosX86_64, RuntimeVariant::LinuxCpu, RuntimeVariant::LinuxArm64] {
        assert_eq!(v.recommended_model(), ("cohere-transcribe-2.0-nano", "q8_0"));
    }
    for v in [
        RuntimeVariant::WindowsCuda13,
        RuntimeVariant::WindowsVulkan,
        RuntimeVariant::MacosArm64,
        RuntimeVariant::LinuxCuda13,
        RuntimeVariant::LinuxVulkan,
    ] {
        assert_eq!(v.recommended_model(), ("cohere-transcribe-2.0", "q8_0"));
    }
}

#[test]
fn linux_variant_decision_and_core_counting() {
    let cuda = decide_linux_x86_64_variant(&Ok("NVIDIA GeForce RTX 4090, 580.10, 8.9\n".into()), true);
    assert_eq!(cuda.variant, RuntimeVariant::LinuxCuda13);
    let vk = decide_linux_x86_64_variant(&Err("not found".into()), true);
    assert_eq!(vk.variant, RuntimeVariant::LinuxVulkan);
    let cpu = decide_linux_x86_64_variant(&Err("not found".into()), false);
    assert_eq!(cpu.variant, RuntimeVariant::LinuxCpu);

    // Hybrid CPU: 4 P-cores (5000 MHz, 2 threads each) + 4 E-cores (3600 MHz) -> 4 P-cores.
    let hybrid = [
        (0, 0, Some(5_000_000)),
        (0, 0, Some(5_000_000)),
        (0, 1, Some(5_000_000)),
        (0, 2, Some(5_000_000)),
        (0, 3, Some(5_000_000)),
        (0, 4, Some(3_600_000)),
        (0, 5, Some(3_600_000)),
    ];
    assert_eq!(count_linux_performance_cores(&hybrid), 4);
}

// ---------------------------------------------------------------- variant detection

#[test]
fn rtx_4070_ti_with_driver_621_picks_cuda13() {
    let d = decide_windows_variant(&Ok("NVIDIA GeForce RTX 4070 Ti, 621.40, 8.9\r\n".into()), true);
    assert_eq!(d.variant, RuntimeVariant::WindowsCuda13);
    assert_eq!(d.reason, "NVIDIA GeForce RTX 4070 Ti / driver 621.40 / sm_89 → CUDA");
    assert_eq!(d.gpus.len(), 1);
    assert_eq!(d.gpus[0].driver_version, "621.40");
    assert_eq!(d.gpus[0].compute_cap, "8.9");
    assert_eq!(d.gpus[0].cuda_unsupported_reason, None);
}

#[test]
fn multi_gpu_uses_the_first_cuda_capable_one() {
    let out = "NVIDIA GeForce GTX 1060 6GB, 581.15, 6.1\nNVIDIA GeForce RTX 3060, 581.15, 8.6\n";
    let d = decide_windows_variant(&Ok(out.into()), false);
    assert_eq!(d.variant, RuntimeVariant::WindowsCuda13);
    assert!(d.reason.starts_with("NVIDIA GeForce RTX 3060 / driver 581.15 / sm_86"), "{}", d.reason);
    assert_eq!(d.gpus.len(), 2);
    assert!(d.gpus[0].cuda_unsupported_reason.as_deref().unwrap().contains("compute capability 6.1"));
}

#[test]
fn old_driver_falls_to_vulkan_or_cpu_with_reason() {
    let out = Ok("NVIDIA GeForce RTX 2080, 572.83, 7.5".to_string());
    let d = decide_windows_variant(&out, true);
    assert_eq!(d.variant, RuntimeVariant::WindowsVulkan);
    assert!(d.reason.contains("driver 572.83 < 580"), "{}", d.reason);
    assert!(d.reason.ends_with("vulkan-1.dll found → Vulkan"), "{}", d.reason);
    let d = decide_windows_variant(&out, false);
    assert_eq!(d.variant, RuntimeVariant::WindowsCpu);
    assert!(d.reason.ends_with("vulkan-1.dll not found → CPU"));
}

#[test]
fn compute_cap_boundary_and_exact_driver_minimum() {
    // driver exactly 580 and sm_75 qualify; sm_72 does not.
    assert_eq!(decide_windows_variant(&Ok("Tesla T4, 580.00, 7.5".into()), false).variant, RuntimeVariant::WindowsCuda13);
    assert_eq!(decide_windows_variant(&Ok("Jetson, 590.10, 7.2".into()), false).variant, RuntimeVariant::WindowsCpu);
}

#[test]
fn missing_or_failing_nvidia_smi() {
    let missing: Result<String, String> = Err("cannot start \"nvidia-smi.exe\": program not found".into());
    let d = decide_windows_variant(&missing, true);
    assert_eq!(d.variant, RuntimeVariant::WindowsVulkan);
    assert!(d.reason.contains("nvidia-smi: cannot start"), "{}", d.reason);
    assert!(d.gpus.is_empty());
    assert_eq!(decide_windows_variant(&missing, false).variant, RuntimeVariant::WindowsCpu);
    // Ran but printed nothing / garbage.
    let d = decide_windows_variant(&Ok("\n".into()), false);
    assert_eq!(d.variant, RuntimeVariant::WindowsCpu);
    assert!(d.reason.starts_with("nvidia-smi reported no GPU"));
    let d = decide_windows_variant(&Ok("Some GPU, [N/A], [N/A]".into()), false);
    assert_eq!(d.variant, RuntimeVariant::WindowsCpu);
    assert!(d.reason.contains("unreadable driver version"), "{}", d.reason);
}

#[test]
fn gpu_names_with_commas_keep_driver_and_cc_from_the_right() {
    let g = parse_nvidia_smi("Weird, Name GPU, 600.1, 9.0");
    assert_eq!(g[0].name, "Weird, Name GPU");
    assert_eq!(g[0].driver_version, "600.1");
    assert_eq!(g[0].compute_cap, "9.0");
}

#[test]
fn performance_core_count_from_efficiency_classes() {
    // i7-13700K: 8 P-cores (class 1) + 8 E-cores (class 0).
    let mut classes = vec![1u8; 8];
    classes.extend([0u8; 8]);
    assert_eq!(count_performance_cores(&classes), 8);
    // Non-hybrid: every core reports class 0 → physical core count.
    assert_eq!(count_performance_cores(&[0; 6]), 6);
    assert_eq!(count_performance_cores(&[]), 0);
}

#[test]
fn performance_core_count_on_this_machine_is_positive() {
    let n = performance_core_count().unwrap();
    assert!(n > 0 && n <= std::thread::available_parallelism().unwrap().get() as u32);
}

// ---------------------------------------------------------------- self-test parsing

const VERSION_OUT: &str = "=== build info ===\n  version       : 0.8.58\n  git sha       : ce620b0c\n  build type    : Release\n  os            : windows\n  arch          : x86_64\n  ggml backends : cpu\n\n";
const DIAG_CPU: &str = "=== build info ===\n  version       : 0.8.58\n  ggml backends : cpu\n\n=== runtime env ===\n  PATH = C:\\secret\n\n=== ggml backends + devices ===\n  registered backends: 1\n    [0] CPU (devices: 1)\n  registered devices : 1\n    [0] cpu    name=CPU desc=13th Gen Intel(R) Core(TM) i7-13700K mem=9145/32449 MiB id=?\n";
/// Real `crispasr --diagnostics` (stderr) of the 0.8.58 Vulkan build on RTX 4070 Ti + UHD 770.
const DIAG_GPU: &str = "=== ggml backends + devices ===\nggml_vulkan: Found 2 Vulkan devices:\nggml_vulkan: 0 = NVIDIA GeForce RTX 4070 Ti (NVIDIA) | uma: 0 | rebar: 1 | fp16: 1\nggml_vulkan: 1 = Intel(R) UHD Graphics 770 (Intel Corporation) | uma: 1\n  registered backends: 2\n    [0] Vulkan (devices: 2)\n    [1] CPU (devices: 1)\n  registered devices : 3\n    [0] gpu    name=Vulkan0 desc=NVIDIA GeForce RTX 4070 Ti mem=11226/11994 MiB id=0000:01:00.0\n    [1] igpu   name=Vulkan1 desc=Intel(R) UHD Graphics 770 mem=15456/16224 MiB id=?\n    [2] cpu    name=CPU desc=13th Gen Intel(R) Core(TM) i7-13700K mem=8953/32449 MiB id=?\n";

#[test]
fn diagnostics_devices_are_parsed_without_env_section() {
    let d = parse_diagnostics_devices(DIAG_CPU);
    assert_eq!(d.len(), 1);
    assert_eq!(d[0].kind, "cpu");
    assert_eq!(d[0].name, "CPU");
    assert_eq!(d[0].description, "13th Gen Intel(R) Core(TM) i7-13700K");
    let g = parse_diagnostics_devices(DIAG_GPU);
    assert_eq!(g.iter().map(|d| d.kind.as_str()).collect::<Vec<_>>(), ["gpu", "igpu", "cpu"]);
    assert_eq!(g[0].name, "Vulkan0");
    assert_eq!(g[0].description, "NVIDIA GeForce RTX 4070 Ti");
}

#[test]
fn self_test_evaluation() {
    let (ok, v, b, _, e) = evaluate_self_test(RuntimeVariant::WindowsCpu, VERSION_OUT, None);
    assert!(ok, "{:?}", e);
    assert_eq!(v.as_deref(), Some("0.8.58"));
    assert_eq!(b.as_deref(), Some("cpu"));
    // A GPU build that only enumerates the CPU fails (no automatic variant switch).
    let (ok, _, _, _, e) = evaluate_self_test(RuntimeVariant::WindowsVulkan, VERSION_OUT, Some(DIAG_CPU));
    assert!(!ok);
    assert!(e.unwrap().contains("no GPU device"));
    let (ok, _, _, devices, _) = evaluate_self_test(RuntimeVariant::WindowsVulkan, VERSION_OUT, Some(DIAG_GPU));
    assert!(ok);
    assert_eq!(devices.len(), 3);
    let (ok, _, _, _, e) = evaluate_self_test(RuntimeVariant::WindowsCpu, &VERSION_OUT.replace("0.8.58", "0.8.57"), None);
    assert!(!ok);
    assert!(e.unwrap().contains("0.8.57"));
}

// ---------------------------------------------------------------- install (fake transport)

struct BytesDownloader {
    payload: Vec<u8>,
    delay: Duration,
}

struct BytesBody {
    data: Vec<u8>,
    pos: usize,
    delay: Duration,
}

impl Read for BytesBody {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if !self.delay.is_zero() {
            thread::sleep(self.delay);
        }
        let n = 64.min(buf.len()).min(self.data.len() - self.pos);
        buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
        self.pos += n;
        Ok(n)
    }
}

impl DownloadBody for BytesBody {
    fn content_length(&self) -> Option<u64> {
        Some(self.data.len() as u64)
    }
}

impl ModelDownloader for BytesDownloader {
    fn open(&self, _url: &str) -> Result<Box<dyn DownloadBody>, String> {
        Ok(Box::new(BytesBody { data: self.payload.clone(), pos: 0, delay: self.delay }))
    }
}

fn host_variant() -> RuntimeVariant {
    if cfg!(windows) {
        RuntimeVariant::WindowsCpu
    } else {
        RuntimeVariant::MacosArm64
    }
}

fn os_tar() -> PathBuf {
    if cfg!(windows) {
        let root = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        root.join("System32").join("tar.exe")
    } else {
        PathBuf::from("/usr/bin/tar")
    }
}

/// Archive with the release layout `crispasr-test/<exe>` (a dummy, non-runnable executable).
fn fake_release_archive(dir: &Path, marker: &str) -> Vec<u8> {
    let src = dir.join(format!("src-{}", marker));
    let inner = src.join("crispasr-test");
    fs::create_dir_all(&inner).unwrap();
    fs::write(inner.join(host_variant().exe_name()), format!("not a real binary {}", marker)).unwrap();
    fs::write(inner.join("LICENSE"), "MIT").unwrap();
    let out = dir.join(format!("{}.zip", marker));
    let st = Command::new(os_tar())
        .args(["--format", "zip", "-cf"])
        .arg(&out)
        .arg("-C")
        .arg(&src)
        .arg("crispasr-test")
        .status()
        .unwrap();
    assert!(st.success());
    fs::read(out).unwrap()
}

fn spec_for(bytes: &[u8], sha: Option<&str>) -> AssetSpec {
    AssetSpec {
        variant: host_variant(),
        file_name: "crispasr-test.zip".into(),
        url: "https://example.invalid/crispasr-test.zip".into(),
        bytes: bytes.len() as u64,
        sha256: sha.map(str::to_string).unwrap_or_else(|| hex::encode(Sha256::digest(bytes))),
    }
}

fn staging_dirs(data: &Path) -> Vec<String> {
    fs::read_dir(runtime_root(data))
        .map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with(".staging-")).collect())
        .unwrap_or_default()
}

#[test]
fn install_verifies_extracts_atomically_and_writes_manifest() {
    let tmp = tempdir().unwrap();
    let archive = fake_release_archive(tmp.path(), "a");
    let data = tmp.path().join("data");
    let m = AsrRuntimeManager::new(&data, Arc::new(BytesDownloader { payload: archive.clone(), delay: Duration::ZERO }));
    assert_eq!(m.status().state, RuntimeInstallState::NotInstalled);
    assert_eq!(installed_runtime(&data).unwrap(), None);

    let started = m.start_install_spec(spec_for(&archive, None)).unwrap();
    assert_eq!(started.state, RuntimeInstallState::Downloading);
    let st = m.wait(WAIT);
    assert_eq!(st.state, RuntimeInstallState::Installed, "{:?}", st.error);
    assert_eq!(st.variant, Some(host_variant()));
    assert_eq!(st.downloaded_bytes, archive.len() as u64);

    let dir = variant_dir(&data, host_variant());
    assert!(dir.join("LICENSE").is_file());
    let manifest: RuntimeManifest = serde_json::from_slice(&fs::read(dir.join(RUNTIME_MANIFEST_FILE)).unwrap()).unwrap();
    assert_eq!(manifest.variant, host_variant());
    assert_eq!(manifest.version, CRISPASR_VERSION);
    assert_eq!(manifest.sha256, hex::encode(Sha256::digest(&archive)));
    assert_eq!(manifest.bytes, archive.len() as u64);
    assert_eq!(manifest.exe, host_variant().exe_name());
    assert!(staging_dirs(&data).is_empty());

    // Manifest round-trip through the Phase 3 API and a manager restart.
    let rt = installed_runtime(&data).unwrap().expect("installed");
    assert_eq!(rt.variant, host_variant());
    assert_eq!(rt.version, "0.8.58");
    assert_eq!(rt.exe_path, dir.join(host_variant().exe_name()));
    assert!(rt.threads > 0);
    let m2 = AsrRuntimeManager::new(&data, Arc::new(BytesDownloader { payload: vec![], delay: Duration::ZERO }));
    let st2 = m2.status();
    assert_eq!(st2.state, RuntimeInstallState::Installed);
    assert_eq!(st2.sha256, Some(manifest.sha256.clone()));

    // The dummy executable cannot run: self-test fails, the install is kept, no variant switch.
    let report = st.self_test.expect("self-test ran after install");
    assert!(!report.passed);
    assert!(report.error.is_some());
    assert!(st.error.unwrap().contains("self-test failed"));
    assert_eq!(installed_runtime(&data).unwrap().unwrap().variant, host_variant());

    // A missing executable is an error, not "not installed".
    fs::remove_file(dir.join(host_variant().exe_name())).unwrap();
    assert!(installed_runtime(&data).unwrap_err().contains("missing"));
    let m3 = AsrRuntimeManager::new(&data, Arc::new(BytesDownloader { payload: vec![], delay: Duration::ZERO }));
    assert_eq!(m3.status().state, RuntimeInstallState::Failed);
}

#[test]
fn sha_mismatch_rejects_install_and_leaves_nothing() {
    let tmp = tempdir().unwrap();
    let archive = fake_release_archive(tmp.path(), "b");
    let data = tmp.path().join("data");
    let m = AsrRuntimeManager::new(&data, Arc::new(BytesDownloader { payload: archive.clone(), delay: Duration::ZERO }));
    m.start_install_spec(spec_for(&archive, Some(&"0".repeat(64)))).unwrap();
    let st = m.wait(WAIT);
    assert_eq!(st.state, RuntimeInstallState::Failed);
    assert!(st.error.as_deref().unwrap().contains("SHA-256 mismatch"), "{:?}", st.error);
    assert!(!variant_dir(&data, host_variant()).exists());
    assert!(staging_dirs(&data).is_empty());
    assert_eq!(installed_runtime(&data).unwrap(), None);
}

#[test]
fn failed_reinstall_keeps_previous_runtime() {
    let tmp = tempdir().unwrap();
    let good = fake_release_archive(tmp.path(), "good");
    let data = tmp.path().join("data");
    let m = AsrRuntimeManager::new(&data, Arc::new(BytesDownloader { payload: good.clone(), delay: Duration::ZERO }));
    m.start_install_spec(spec_for(&good, None)).unwrap();
    assert_eq!(m.wait(WAIT).state, RuntimeInstallState::Installed);
    let sha_before = m.status().sha256;

    // Same transport, wrong pinned hash → re-install fails, previous runtime survives.
    m.start_install_spec(spec_for(&good, Some(&"f".repeat(64)))).unwrap();
    let st = m.wait(WAIT);
    assert_eq!(st.state, RuntimeInstallState::Installed);
    assert_eq!(st.sha256, sha_before);
    assert!(st.notice.as_deref().unwrap().contains("previous runtime kept"));
    assert!(installed_runtime(&data).unwrap().is_some());
}

#[test]
fn cancel_during_download_removes_staging() {
    let tmp = tempdir().unwrap();
    let archive = fake_release_archive(tmp.path(), "c");
    let data = tmp.path().join("data");
    let m = AsrRuntimeManager::new(&data, Arc::new(BytesDownloader { payload: archive.clone(), delay: Duration::from_millis(20) }));
    m.start_install_spec(spec_for(&archive, None)).unwrap();
    thread::sleep(Duration::from_millis(150));
    m.cancel();
    let st = m.wait(WAIT);
    assert_eq!(st.state, RuntimeInstallState::Cancelled);
    assert_eq!(st.downloaded_bytes, 0);
    assert!(staging_dirs(&data).is_empty());
    assert_eq!(installed_runtime(&data).unwrap(), None);
}

#[test]
fn unsupported_variant_is_rejected_before_download() {
    let tmp = tempdir().unwrap();
    let m = AsrRuntimeManager::new(tmp.path(), Arc::new(BytesDownloader { payload: vec![], delay: Duration::ZERO }));
    let other = if cfg!(windows) { "macos-arm64" } else { "windows-cpu" };
    assert!(m.start_install(Some(other)).unwrap_err().contains("does not run on this platform"));
    assert!(m.start_install(Some("nope")).unwrap_err().contains("unknown CrispASR variant"));
}

// ---------------------------------------------------------------- real machine (run explicitly)

/// `cargo test real_detect -- --ignored --nocapture`
#[test]
#[ignore]
fn real_detect_prints_choice() {
    let d = detect().unwrap();
    println!("{}", serde_json::to_string_pretty(&d).unwrap());
}

/// Downloads the real pinned asset (windows-cpu ≈ 10 MB / macos-arm64 ≈ 19 MB, or the variant in
/// `LECTRA_TEST_CRISPASR_VARIANT`), installs into a temp dir and self-tests it.
/// `cargo test real_install -- --ignored --nocapture`
#[test]
#[ignore]
fn real_install_and_self_test() {
    let tmp = tempdir().unwrap();
    let m = AsrRuntimeManager::new(tmp.path(), Arc::new(HttpDownloader::default()));
    let variant = std::env::var("LECTRA_TEST_CRISPASR_VARIANT").unwrap_or_else(|_| host_variant().id().to_string());
    m.start_install(Some(&variant)).unwrap();
    let st = m.wait(Duration::from_secs(1800));
    println!("{}", serde_json::to_string_pretty(&st).unwrap());
    assert_eq!(st.state, RuntimeInstallState::Installed, "{:?}", st.error);
    let report = st.self_test.expect("self-test");
    assert!(report.passed, "{:?}", report.error);
    let rt = installed_runtime(tmp.path()).unwrap().unwrap();
    println!("installed_runtime: {:?}", rt);
    let again = m.self_test().unwrap();
    assert!(again.passed);
}
