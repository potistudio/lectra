//! OS privacy permissions: microphone access request and opening the matching System Settings
//! pane.
//!
//! - `request_microphone_permission` reads the AVFoundation authorization status (macOS) and,
//!   when the user has not decided yet, briefly opens the default input stream with `cpal`,
//!   which makes macOS show its native microphone dialog. It never panics: no input device,
//!   headless machines and stream errors all map to `unavailable` / `prompted`.
//! - `open_privacy_settings` only opens a fixed allowlist of `x-apple.systempreferences:` URLs
//!   via `/usr/bin/open`; callers pass a *kind*, never a URL, so no arbitrary URL can be opened.

use serde::{Deserialize, Serialize};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionStatus {
    /// Access is granted.
    Granted,
    /// The OS dialog was triggered (or is still pending); the user has not answered yet.
    Prompted,
    /// The user (or an MDM policy) denied access; it must be changed in System Settings.
    Denied,
    /// No input device / not determinable on this platform.
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionActionResult {
    /// Which permission this is about (`"microphone"`).
    pub kind: String,
    pub status: PermissionStatus,
    /// Why: `granted | prompted | denied | restricted | no_device | unknown`. The UI localizes it.
    pub reason: String,
    /// Settings pane kind (for `open_privacy_settings`) that fixes a denial, if any.
    pub settings_kind: Option<String>,
}

/// Privacy pane kinds accepted by `open_privacy_settings` (the allowlist).
pub const PRIVACY_SETTINGS_KINDS: &[&str] = &[
    "microphone",
    "audio_capture",
    "screen_recording",
    "accessibility",
];

/// Allowlisted System Settings URLs for a pane kind, best first (later entries are fallbacks).
/// Unknown kinds are rejected; a URL can never be supplied by the caller.
pub fn privacy_settings_urls(kind: &str) -> Result<&'static [&'static str], String> {
    const MIC: &[&str] = &["x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"];
    const AUDIO_CAPTURE: &[&str] = &[
        "x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture",
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    ];
    const SCREEN: &[&str] = &["x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"];
    const ACCESSIBILITY: &[&str] = &["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"];
    match kind {
        "microphone" => Ok(MIC),
        "audio_capture" => Ok(AUDIO_CAPTURE),
        "screen_recording" => Ok(SCREEN),
        "accessibility" => Ok(ACCESSIBILITY),
        other => Err(format!(
            "unknown privacy settings kind '{}' (allowed: {})",
            other.chars().take(64).collect::<String>(),
            PRIVACY_SETTINGS_KINDS.join(", ")
        )),
    }
}

/// Passive read of macOS Accessibility trust (required for Zoom pre-join dialog automation).
/// Never shows a system prompt. Returns `true` on non-macOS platforms.
pub fn accessibility_permission_granted() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::accessibility_permission_granted()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// Passive read of macOS Screen Recording access (used for Zoom window title & system audio).
/// Never shows a system prompt. Returns `true` on non-macOS platforms.
pub fn screen_recording_permission_granted() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::screen_recording_permission_granted()
    }
    #[cfg(not(target_os = "macos"))]
    {
        true
    }
}

/// Open the System Settings privacy pane for `kind` (allowlist only).
pub fn open_privacy_settings(kind: &str) -> Result<(), String> {
    let urls = privacy_settings_urls(kind)?;
    open_urls(urls)
}

#[cfg(target_os = "macos")]
fn open_urls(urls: &[&str]) -> Result<(), String> {
    let mut last_err = String::from("no settings URL");
    for url in urls {
        match std::process::Command::new("/usr/bin/open")
            .arg(url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
        {
            Ok(s) if s.success() => return Ok(()),
            Ok(s) => last_err = format!("/usr/bin/open exited with {}", s),
            Err(e) => last_err = format!("cannot run /usr/bin/open: {}", e),
        }
    }
    Err(format!("could not open System Settings: {}", last_err))
}

#[cfg(not(target_os = "macos"))]
fn open_urls(_urls: &[&str]) -> Result<(), String> {
    Err("opening privacy settings is only supported on macOS".into())
}

// ---------------------------------------------------------------------- microphone

/// AVAuthorizationStatus values (AVFoundation).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MicAuthorization {
    NotDetermined,
    Restricted,
    Denied,
    Authorized,
    /// Not macOS / status could not be read.
    Unknown,
}

impl MicAuthorization {
    pub fn from_raw(v: isize) -> Self {
        match v {
            0 => Self::NotDetermined,
            1 => Self::Restricted,
            2 => Self::Denied,
            3 => Self::Authorized,
            _ => Self::Unknown,
        }
    }
}

fn result(status: PermissionStatus, reason: &str) -> PermissionActionResult {
    let settings_kind = matches!(status, PermissionStatus::Denied | PermissionStatus::Prompted)
        .then(|| "microphone".to_string());
    PermissionActionResult { kind: "microphone".into(), status, reason: reason.into(), settings_kind }
}

/// Pure mapping from (status before, status after the probe, probe outcome) to the result.
/// `probe` is `None` when no probe was needed, `Some(Ok(()))` when the stream opened and
/// `Some(Err(_))` when no input device could be opened.
pub fn decide_microphone_result(
    before: MicAuthorization,
    after: MicAuthorization,
    probe: Option<&Result<(), String>>,
) -> PermissionActionResult {
    let effective = if before == MicAuthorization::NotDetermined { after } else { before };
    let no_device = |e: &String| {
        eprintln!("microphone probe failed: {}", e);
        result(PermissionStatus::Unavailable, "no_device")
    };
    match effective {
        MicAuthorization::Authorized => match probe {
            Some(Err(e)) if before != MicAuthorization::Authorized => no_device(e),
            _ => result(PermissionStatus::Granted, "granted"),
        },
        MicAuthorization::Denied => result(PermissionStatus::Denied, "denied"),
        MicAuthorization::Restricted => result(PermissionStatus::Denied, "restricted"),
        MicAuthorization::NotDetermined => match probe {
            Some(Err(e)) => no_device(e),
            _ => result(PermissionStatus::Prompted, "prompted"),
        },
        MicAuthorization::Unknown => match probe {
            Some(Ok(())) => result(PermissionStatus::Granted, "granted"),
            Some(Err(e)) => no_device(e),
            None => result(PermissionStatus::Unavailable, "unknown"),
        },
    }
}

/// Read the current microphone authorization (macOS AVFoundation; `Unknown` elsewhere).
pub fn microphone_authorization() -> MicAuthorization {
    #[cfg(target_os = "macos")]
    {
        macos::microphone_authorization()
    }
    #[cfg(not(target_os = "macos"))]
    {
        MicAuthorization::Unknown
    }
}

/// Briefly open the default input stream (this is what makes macOS show its dialog), on a
/// dedicated thread with a timeout so a stuck CoreAudio call can never hang the caller.
pub fn probe_default_input(hold: Duration, timeout: Duration) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel::<Result<(), String>>();
    std::thread::Builder::new()
        .name("lectra-mic-probe".into())
        .spawn(move || {
            let r = std::panic::catch_unwind(|| open_and_hold(hold))
                .unwrap_or_else(|_| Err("audio backend panicked while opening the input".into()));
            let _ = tx.send(r);
        })
        .map_err(|e| format!("cannot start microphone probe: {}", e))?;
    rx.recv_timeout(timeout)
        .unwrap_or_else(|_| Err("timed out opening the audio input (permission dialog pending?)".into()))
}

fn open_and_hold(hold: Duration) -> Result<(), String> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    let host = cpal::default_host();
    let device = host.default_input_device().ok_or_else(|| "no audio input device is available".to_string())?;
    let config = device.default_input_config().map_err(|e| format!("input device not usable: {}", e))?;
    let stream = device
        .build_input_stream_raw(
            &config.config(),
            config.sample_format(),
            |_data: &cpal::Data, _: &cpal::InputCallbackInfo| {},
            |_e| {},
            Some(Duration::from_secs(3)),
        )
        .map_err(|e| format!("cannot open input stream: {}", e))?;
    stream.play().map_err(|e| format!("cannot start input stream: {}", e))?;
    std::thread::sleep(hold);
    drop(stream);
    Ok(())
}

/// Trigger the OS microphone dialog if needed and report the resulting state.
pub fn request_microphone_permission() -> PermissionActionResult {
    let before = microphone_authorization();
    let probe = match before {
        MicAuthorization::Authorized | MicAuthorization::Denied | MicAuthorization::Restricted => None,
        MicAuthorization::NotDetermined | MicAuthorization::Unknown => {
            Some(probe_default_input(Duration::from_millis(300), Duration::from_secs(5)))
        }
    };
    let after = if probe.is_some() { microphone_authorization() } else { before };
    decide_microphone_result(before, after, probe.as_ref())
}

#[cfg(target_os = "macos")]
mod macos {
    use super::MicAuthorization;
    use std::ffi::{c_char, c_void};

    #[link(name = "AVFoundation", kind = "framework")]
    extern "C" {
        static AVMediaTypeAudio: *const c_void;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }

    pub fn accessibility_permission_granted() -> bool {
        // SAFETY: pure read-only CoreFoundation/Accessibility query; never shows UI.
        unsafe { AXIsProcessTrusted() }
    }

    pub fn screen_recording_permission_granted() -> bool {
        // SAFETY: pure read-only CoreGraphics preflight check (macOS 10.15+); never shows UI.
        unsafe { CGPreflightScreenCaptureAccess() }
    }

    #[link(name = "objc")]
    extern "C" {
        fn objc_getClass(name: *const c_char) -> *mut c_void;
        fn sel_registerName(name: *const c_char) -> *mut c_void;
        fn objc_msgSend();
    }

    /// `[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeAudio]` — a pure status
    /// read that never shows UI.
    pub fn microphone_authorization() -> MicAuthorization {
        // SAFETY: class/selector names are NUL-terminated literals; objc_msgSend is cast to the
        // exact signature of `+[AVCaptureDevice authorizationStatusForMediaType:]`
        // (id self, SEL, NSString*) -> NSInteger. Null class/selector are checked first.
        unsafe {
            let class = objc_getClass(c"AVCaptureDevice".as_ptr());
            let sel = sel_registerName(c"authorizationStatusForMediaType:".as_ptr());
            if class.is_null() || sel.is_null() || AVMediaTypeAudio.is_null() {
                return MicAuthorization::Unknown;
            }
            let send: unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_void) -> isize =
                std::mem::transmute::<unsafe extern "C" fn(), unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_void) -> isize>(
                    objc_msgSend,
                );
            MicAuthorization::from_raw(send(class, sel, AVMediaTypeAudio))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn privacy_settings_allowlist() {
        assert_eq!(
            privacy_settings_urls("microphone").unwrap(),
            ["x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone"]
        );
        let ac = privacy_settings_urls("audio_capture").unwrap();
        assert!(ac[0].ends_with("Privacy_AudioCapture"));
        assert!(ac[1].ends_with("Privacy_ScreenCapture"), "fallback to screen capture");
        assert!(privacy_settings_urls("screen_recording").unwrap()[0].ends_with("Privacy_ScreenCapture"));
        assert!(privacy_settings_urls("accessibility").unwrap()[0].ends_with("Privacy_Accessibility"));
        for k in PRIVACY_SETTINGS_KINDS {
            for url in privacy_settings_urls(k).unwrap() {
                assert!(url.starts_with("x-apple.systempreferences:com.apple.preference.security?Privacy_"));
            }
        }
    }

    #[test]
    fn privacy_settings_rejects_unknown_and_urls() {
        for bad in [
            "",
            "Microphone",
            "camera",
            "https://evil.example",
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
            "file:///etc/passwd",
            "microphone; rm -rf /",
            "../microphone",
        ] {
            let e = privacy_settings_urls(bad).unwrap_err();
            assert!(e.contains("unknown privacy settings kind"), "{}", e);
            assert!(open_privacy_settings(bad).is_err());
        }
        // Error message is bounded even for huge input.
        assert!(privacy_settings_urls(&"x".repeat(10_000)).unwrap_err().len() < 200);
    }

    #[test]
    fn microphone_result_mapping() {
        use MicAuthorization::*;
        use PermissionStatus as P;
        let ok: Result<(), String> = Ok(());
        let no_dev: Result<(), String> = Err("no audio input device is available".into());

        assert_eq!(decide_microphone_result(Authorized, Authorized, None).status, P::Granted);
        let d = decide_microphone_result(Denied, Denied, None);
        assert_eq!(d.status, P::Denied);
        assert_eq!(d.settings_kind.as_deref(), Some("microphone"));
        assert_eq!(decide_microphone_result(Restricted, Restricted, None).status, P::Denied);
        // Dialog shown, user has not answered yet.
        let p = decide_microphone_result(NotDetermined, NotDetermined, Some(&ok));
        assert_eq!(p.status, P::Prompted);
        assert_eq!(p.reason, "prompted");
        // User answered while the probe was open.
        assert_eq!(decide_microphone_result(NotDetermined, Authorized, Some(&ok)).status, P::Granted);
        assert_eq!(decide_microphone_result(NotDetermined, Denied, Some(&ok)).status, P::Denied);
        // Headless / no mic.
        assert_eq!(decide_microphone_result(NotDetermined, NotDetermined, Some(&no_dev)).status, P::Unavailable);
        assert_eq!(decide_microphone_result(Unknown, Unknown, Some(&no_dev)).status, P::Unavailable);
        assert_eq!(decide_microphone_result(Unknown, Unknown, Some(&ok)).status, P::Granted);
        assert_eq!(decide_microphone_result(Unknown, Unknown, None).status, P::Unavailable);
        assert_eq!(MicAuthorization::from_raw(3), Authorized);
        assert_eq!(MicAuthorization::from_raw(42), Unknown);
    }

    #[test]
    fn microphone_authorization_read_never_panics() {
        // Pure status read: must not show UI or panic, even on CI/headless machines.
        let _ = microphone_authorization();
    }

    #[test]
    fn serializes_snake_case() {
        let r = decide_microphone_result(MicAuthorization::Denied, MicAuthorization::Denied, None);
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["status"], "denied");
        assert_eq!(v["kind"], "microphone");
    }
}
