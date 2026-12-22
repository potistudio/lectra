//! OS privacy permissions: native macOS permission dialogs (microphone, system audio capture,
//! screen recording, accessibility) and opening the matching System Settings pane.
//!
//! - `request_microphone_permission` calls macOS's native `AVCaptureDevice requestAccessForMediaType:`
//!   dialog (waiting for the user's answer instead of a brief probe).
//! - `request_audio_capture_permission` triggers macOS 14.2+'s Core Audio Process Tap permission
//!   dialog (`NSAudioCaptureUsageDescription`).
//! - `request_screen_recording_permission` triggers macOS's `CGRequestScreenCaptureAccess()`
//!   dialog so Zoom window titles can be read.
//! - `request_accessibility_permission` triggers macOS's `AXIsProcessTrustedWithOptions` prompt
//!   dialog so Zoom pre-join dialogs can be automated when enabled.
//! - `audio_capture_permission_granted`, `screen_recording_permission_granted` and
//!   `accessibility_permission_granted` only read the current state and never prompt.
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
    /// Which permission this is about: `microphone | audio_capture | screen_recording | accessibility`.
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

/// Passive read of macOS Screen Recording access (used for Zoom window titles).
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

/// Passive read of macOS "System Audio Recording" access (used to capture Zoom's audio). Never
/// shows a system prompt; `false` also when macOS does not reveal the state. Returns `true` on
/// non-macOS platforms.
pub fn audio_capture_permission_granted() -> bool {
    #[cfg(target_os = "macos")]
    {
        macos::audio_capture_permission_granted()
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

    pub fn as_precheck_str(self) -> &'static str {
        match self {
            Self::Authorized => "granted",
            Self::Denied | Self::Restricted => "denied",
            Self::NotDetermined => "not_determined",
            Self::Unknown => "unknown",
        }
    }
}

fn kind_result(kind: &str, status: PermissionStatus, reason: &str) -> PermissionActionResult {
    let settings_kind = matches!(status, PermissionStatus::Denied | PermissionStatus::Prompted)
        .then(|| kind.to_string());
    PermissionActionResult { kind: kind.into(), status, reason: reason.into(), settings_kind }
}

fn result(status: PermissionStatus, reason: &str) -> PermissionActionResult {
    kind_result("microphone", status, reason)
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

/// Pure mapping for Screen Recording permission request outcomes.
pub fn decide_screen_recording_result(already_granted: bool, requested_granted: bool) -> PermissionActionResult {
    if already_granted || requested_granted {
        kind_result("screen_recording", PermissionStatus::Granted, "granted")
    } else {
        kind_result("screen_recording", PermissionStatus::Prompted, "prompted")
    }
}

/// `lectra_macos_request_audio_capture_permission` return value before macOS 14.2.
pub const AUDIO_CAPTURE_UNSUPPORTED_OS: i32 = -1;

/// Pure mapping for macOS 14.2+ Core Audio Process Tap ("System Audio Recording Only")
/// permission requests. A probe that ran does not prove access (a denied tap is just silent), so it
/// is `granted` only when the preflight says so (`granted`), and `prompted` otherwise.
pub fn decide_audio_capture_result(tap_probe_rc: i32, granted: bool) -> PermissionActionResult {
    match tap_probe_rc {
        _ if granted => kind_result("audio_capture", PermissionStatus::Granted, "granted"),
        0 => kind_result("audio_capture", PermissionStatus::Prompted, "prompted"),
        AUDIO_CAPTURE_UNSUPPORTED_OS => kind_result("audio_capture", PermissionStatus::Unavailable, "unknown"),
        rc => {
            eprintln!("Core Audio Process Tap permission probe failed (OSStatus {rc})");
            kind_result("audio_capture", PermissionStatus::Denied, "denied")
        }
    }
}

/// Pure mapping for macOS Accessibility permission request outcomes.
pub fn decide_accessibility_result(already_granted: bool, requested_granted: bool) -> PermissionActionResult {
    if already_granted || requested_granted {
        kind_result("accessibility", PermissionStatus::Granted, "granted")
    } else {
        kind_result("accessibility", PermissionStatus::Prompted, "prompted")
    }
}

/// Trigger the OS microphone dialog if needed and report the resulting state.
pub fn request_microphone_permission() -> PermissionActionResult {
    let before = microphone_authorization();
    #[cfg(target_os = "macos")]
    {
        match before {
            MicAuthorization::Authorized | MicAuthorization::Denied | MicAuthorization::Restricted => {
                decide_microphone_result(before, before, None)
            }
            MicAuthorization::NotDetermined => {
                let after = macos::request_microphone_permission(60_000);
                decide_microphone_result(before, after, Some(&Ok(())))
            }
            MicAuthorization::Unknown => {
                let probe = probe_default_input(Duration::from_millis(300), Duration::from_secs(5));
                let after = microphone_authorization();
                decide_microphone_result(before, after, Some(&probe))
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let probe = match before {
            MicAuthorization::Authorized | MicAuthorization::Denied | MicAuthorization::Restricted => None,
            MicAuthorization::NotDetermined | MicAuthorization::Unknown => {
                Some(probe_default_input(Duration::from_millis(300), Duration::from_secs(5)))
            }
        };
        let after = if probe.is_some() { microphone_authorization() } else { before };
        decide_microphone_result(before, after, probe.as_ref())
    }
}

/// Trigger macOS 14.2+'s native "System Audio Recording Only" permission dialog. Other OSes
/// need no such permission for Zoom capture and report `granted`.
pub fn request_audio_capture_permission() -> PermissionActionResult {
    #[cfg(target_os = "macos")]
    {
        if macos::audio_capture_permission_granted() {
            return decide_audio_capture_result(0, true);
        }
        let rc = macos::request_audio_capture_permission();
        decide_audio_capture_result(rc, macos::audio_capture_permission_granted())
    }
    #[cfg(not(target_os = "macos"))]
    {
        kind_result("audio_capture", PermissionStatus::Granted, "granted")
    }
}

/// Trigger macOS's native Screen Recording permission dialog. macOS applies a new grant only
/// after Lectra is relaunched, so a fresh request reports `prompted`. Other OSes report `granted`.
pub fn request_screen_recording_permission() -> PermissionActionResult {
    #[cfg(target_os = "macos")]
    {
        let before = macos::screen_recording_permission_granted();
        if before {
            return decide_screen_recording_result(true, true);
        }
        let after = macos::request_screen_recording_permission();
        decide_screen_recording_result(false, after)
    }
    #[cfg(not(target_os = "macos"))]
    {
        kind_result("screen_recording", PermissionStatus::Granted, "granted")
    }
}

/// Trigger macOS's native Accessibility permission dialog (`AXIsProcessTrustedWithOptions`).
/// Other OSes report `granted` (no such permission gate).
pub fn request_accessibility_permission() -> PermissionActionResult {
    #[cfg(target_os = "macos")]
    {
        let before = macos::accessibility_permission_granted();
        if before {
            return decide_accessibility_result(true, true);
        }
        let after = macos::request_accessibility_permission();
        decide_accessibility_result(false, after)
    }
    #[cfg(not(target_os = "macos"))]
    {
        kind_result("accessibility", PermissionStatus::Granted, "granted")
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::MicAuthorization;

    extern "C" {
        fn lectra_macos_mic_auth_status() -> i32;
        fn lectra_macos_request_mic_permission(timeout_ms: u32) -> i32;
        fn lectra_macos_screen_capture_preflight() -> i32;
        fn lectra_macos_request_screen_capture_permission() -> i32;
        fn lectra_macos_accessibility_preflight() -> i32;
        fn lectra_macos_request_accessibility_permission() -> i32;
        fn lectra_macos_request_audio_capture_permission() -> i32;
        fn lectra_macos_audio_capture_preflight() -> i32;
    }

    pub fn accessibility_permission_granted() -> bool {
        // SAFETY: pure read-only AXIsProcessTrusted() call; never shows UI.
        unsafe { lectra_macos_accessibility_preflight() != 0 }
    }

    pub fn request_accessibility_permission() -> bool {
        // SAFETY: AXIsProcessTrustedWithOptions with kAXTrustedCheckOptionPrompt = @YES.
        unsafe { lectra_macos_request_accessibility_permission() != 0 }
    }

    pub fn screen_recording_permission_granted() -> bool {
        // SAFETY: pure read-only CGPreflightScreenCaptureAccess() call; never shows UI.
        unsafe { lectra_macos_screen_capture_preflight() != 0 }
    }

    pub fn request_screen_recording_permission() -> bool {
        // SAFETY: CGRequestScreenCaptureAccess() triggers macOS's Screen Recording prompt.
        unsafe { lectra_macos_request_screen_capture_permission() != 0 }
    }

    pub fn audio_capture_permission_granted() -> bool {
        // SAFETY: read-only lookup without arguments; never shows UI.
        unsafe { lectra_macos_audio_capture_preflight() == 0 }
    }

    pub fn request_audio_capture_permission() -> i32 {
        // SAFETY: creates and tears down a brief private Core Audio Process Tap to trigger
        // macOS 14.2+'s native System Audio Recording Only dialog.
        unsafe { lectra_macos_request_audio_capture_permission() }
    }

    pub fn microphone_authorization() -> MicAuthorization {
        // SAFETY: pure read-only AVCaptureDevice authorizationStatusForMediaType: call.
        MicAuthorization::from_raw(unsafe { lectra_macos_mic_auth_status() as isize })
    }

    pub fn request_microphone_permission(timeout_ms: u32) -> MicAuthorization {
        // SAFETY: calls AVCaptureDevice requestAccessForMediaType: on a background thread
        // and waits up to `timeout_ms` for the user's answer.
        MicAuthorization::from_raw(unsafe { lectra_macos_request_mic_permission(timeout_ms) as isize })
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

    #[test]
    fn screen_audio_and_accessibility_permission_decisions() {
        use PermissionStatus as P;
        let sc_ok = decide_screen_recording_result(true, true);
        assert_eq!((sc_ok.kind.as_str(), sc_ok.status), ("screen_recording", P::Granted));
        assert!(sc_ok.settings_kind.is_none());

        let sc_prompt = decide_screen_recording_result(false, false);
        assert_eq!((sc_prompt.kind.as_str(), sc_prompt.status), ("screen_recording", P::Prompted));
        assert_eq!(sc_prompt.settings_kind.as_deref(), Some("screen_recording"));

        let ac_prompt = decide_audio_capture_result(0, false);
        assert_eq!((ac_prompt.kind.as_str(), ac_prompt.status), ("audio_capture", P::Prompted));
        assert_eq!(ac_prompt.settings_kind.as_deref(), Some("audio_capture"));

        let ac_denied = decide_audio_capture_result(-50, false);
        assert_eq!((ac_denied.kind.as_str(), ac_denied.status), ("audio_capture", P::Denied));
        assert_eq!(ac_denied.settings_kind.as_deref(), Some("audio_capture"));

        // macOS < 14.2: no Process Tap at all; not a denial and no settings pane to fix it.
        let ac_old = decide_audio_capture_result(AUDIO_CAPTURE_UNSUPPORTED_OS, false);
        assert_eq!(decide_audio_capture_result(0, true).status, P::Granted);
        assert_eq!((ac_old.status, ac_old.reason.as_str()), (P::Unavailable, "unknown"));
        assert!(ac_old.settings_kind.is_none());

        // Every kind returned by a request maps to an allowlisted settings pane.
        for r in [&sc_prompt, &ac_prompt, &ac_denied] {
            let k = r.settings_kind.as_deref().unwrap();
            assert!(PRIVACY_SETTINGS_KINDS.contains(&k));
            assert!(privacy_settings_urls(k).is_ok());
        }

        let ax_ok = decide_accessibility_result(true, true);
        assert_eq!((ax_ok.kind.as_str(), ax_ok.status), ("accessibility", P::Granted));
        assert!(ax_ok.settings_kind.is_none());

        let ax_prompt = decide_accessibility_result(false, false);
        assert_eq!((ax_prompt.kind.as_str(), ax_prompt.status), ("accessibility", P::Prompted));
        assert_eq!(ax_prompt.settings_kind.as_deref(), Some("accessibility"));
    }

    /// Off macOS the request commands never show UI and report a consistent, allowlisted result.
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn non_macos_permission_requests_are_no_ops() {
        for (r, kind) in [
            (request_audio_capture_permission(), "audio_capture"),
            (request_screen_recording_permission(), "screen_recording"),
            (request_accessibility_permission(), "accessibility"),
        ] {
            assert_eq!(r.kind, kind);
            assert_eq!(r.status, PermissionStatus::Granted);
            assert!(r.settings_kind.is_none());
        }
        assert!(screen_recording_permission_granted());
        assert!(accessibility_permission_granted());
        assert_eq!(microphone_authorization(), MicAuthorization::Unknown);
    }

    #[test]
    fn mic_precheck_strings() {
        use MicAuthorization::*;
        assert_eq!(Authorized.as_precheck_str(), "granted");
        assert_eq!(Denied.as_precheck_str(), "denied");
        assert_eq!(Restricted.as_precheck_str(), "denied");
        assert_eq!(NotDetermined.as_precheck_str(), "not_determined");
        assert_eq!(Unknown.as_precheck_str(), "unknown");
        for (raw, want) in [(0, NotDetermined), (1, Restricted), (2, Denied), (3, Authorized), (4, Unknown), (-1, Unknown)] {
            assert_eq!(MicAuthorization::from_raw(raw), want);
        }
    }

    /// The macOS status reads are passive (never prompt) and safe to call from a test thread.
    #[cfg(target_os = "macos")]
    #[test]
    fn macos_passive_permission_reads_do_not_prompt() {
        let _ = screen_recording_permission_granted();
        let _ = accessibility_permission_granted();
        assert!(matches!(
            microphone_authorization(),
            MicAuthorization::NotDetermined | MicAuthorization::Restricted | MicAuthorization::Denied | MicAuthorization::Authorized
        ));
    }
}
