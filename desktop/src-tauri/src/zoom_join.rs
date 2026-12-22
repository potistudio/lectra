//! Zoom online class auto-join helpers:
//! - Converts standard `https://*.zoom.us/j/<id>?pwd=...` links into `zoommtg://` direct-launch
//!   URIs so the browser's "Open Zoom Workplace?" prompt is bypassed when possible.
//! - On Windows, optionally automates Zoom's post-launch confirmation dialogs (Zoom Workplace
//!   `VideoPreviewWndClass` + `VideoPreviewFitPanelClass`, legacy video preview, and "Join with
//!   Computer Audio") via native MSAA (`IAccessible` / `oleacc.dll`), scoped strictly to
//!   `Zoom.exe` windows and bounded by a 45-second timeout. No external subprocess is spawned.
//! - On macOS the same dialogs are automated by an `osascript` child (System Events), also bounded
//!   by 45 seconds and only when Accessibility is already granted. Not available on Linux.

use crate::models::AppSettings;
use crate::timetable::{open_online_url, sanitize_online_url};

/// User preferences applied when joining a Zoom class through Lectra.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ZoomJoinPrefs {
    pub auto_confirm: bool,
    pub mic_muted: bool,
    pub video_off: bool,
}

impl ZoomJoinPrefs {
    pub fn from_settings(settings: &AppSettings) -> Self {
        Self {
            auto_confirm: settings.zoom_join_auto_confirm,
            mic_muted: settings.zoom_join_mic != "unmute",
            video_off: settings.zoom_join_video != "on",
        }
    }
}

/// Returns true if `url` targets Zoom (`zoommtg://` or a `*.zoom.us` / `*.zoom.com` host).
pub fn is_zoom_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    if lower.starts_with("zoommtg://") {
        return true;
    }
    let Some((_, rest)) = lower.split_once("://") else {
        return false;
    };
    let host = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("");
    host == "zoom.us"
        || host.ends_with(".zoom.us")
        || host == "zoom.com"
        || host.ends_with(".zoom.com")
}

/// Convert `https://*.zoom.us/j/<meeting_id>[?pwd=<passcode>]` to a `zoommtg://` URI so the
/// Zoom desktop client launches directly without a browser confirmation dialog.
pub fn to_zoom_direct_url(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.to_ascii_lowercase().starts_with("zoommtg://") {
        return Some(trimmed.to_owned());
    }
    if !is_zoom_url(trimmed) {
        return None;
    }
    let (_, rest) = trimmed.split_once("://")?;
    let (host_and_path, query_and_frag) = match rest.split_once('?') {
        Some((hp, qf)) => (hp, Some(qf)),
        None => (rest, None),
    };
    let path_start = host_and_path.find('/')?;
    let path = &host_and_path[path_start..];
    // Match `/j/<digits>` (ignore trailing slashes or extra path segments).
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let j_pos = segments.iter().position(|s| s.eq_ignore_ascii_case("j"))?;
    let raw_id = segments.get(j_pos + 1)?;
    let confno: String = raw_id.chars().filter(|c| c.is_ascii_digit()).collect();
    if !(9..=13).contains(&confno.len()) {
        return None;
    }

    let mut direct = format!("zoommtg://zoom.us/join?action=join&confno={confno}");
    if let Some(qf) = query_and_frag {
        let query = qf.split('#').next().unwrap_or("");
        for pair in query.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k.eq_ignore_ascii_case("pwd")
                    && !v.is_empty()
                    && v.len() <= 256
                    && v.chars().all(|c| !c.is_whitespace() && !c.is_control())
                {
                    direct.push_str("&pwd=");
                    direct.push_str(v);
                    break;
                }
            }
        }
    }
    Some(direct)
}

/// Semantic role of a visible Zoom dialog button identified by its accessible name.
// Used by the Windows MSAA watcher (macOS uses the AppleScript below; tests cover both).
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ZoomButtonKind {
    /// Legacy preview: "Join with Video" / "ビデオ付きで参加"
    JoinWithVideo,
    /// Legacy preview: "Join without Video" / "ビデオなしで参加"
    JoinWithoutVideo,
    /// Audio prompt: "Join with Computer Audio" / "コンピューターオーディオに参加"
    JoinComputerAudio,
    /// Unified preview primary button: "Join" / "参加"
    JoinPreview,
    /// Audio toggle currently ON (clicking mutes/turns it off)
    MicCurrentlyOn,
    /// Audio toggle currently OFF (clicking unmutes/turns it on)
    MicCurrentlyOff,
    /// Video toggle currently ON (clicking stops/turns it off)
    VideoCurrentlyOn,
    /// Video toggle currently OFF (clicking starts/turns it on)
    VideoCurrentlyOff,
}

#[cfg_attr(not(windows), allow(dead_code))]
fn contains_any(text: &str, patterns: &[&str]) -> bool {
    patterns.iter().any(|p| text.contains(p))
}

/// Classify a Zoom button's accessible name (works for Zoom Workplace JP/EN DirectUI MSAA names
/// such as `"オーディオ,オフにする,現在ミュートを解除しています"` and legacy dialogs).
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn classify_zoom_button(name: &str) -> Option<ZoomButtonKind> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();

    // Legacy video preview buttons
    if contains_any(
        &lower,
        &["join without video", "ビデオなしで参加", "ビデオをオフにして参加"],
    ) {
        return Some(ZoomButtonKind::JoinWithoutVideo);
    }
    if contains_any(
        &lower,
        &["join with video", "ビデオ付きで参加", "ビデオをオンにして参加"],
    ) {
        return Some(ZoomButtonKind::JoinWithVideo);
    }

    // Computer audio confirmation dialog
    if contains_any(
        &lower,
        &[
            "join with computer audio",
            "コンピューターオーディオに参加",
            "コンピューター オーディオに参加",
            "コンピュータオーディオに参加",
            "コンピューターでオーディオに参加",
            "コンピュータでオーディオに参加",
        ],
    ) {
        return Some(ZoomButtonKind::JoinComputerAudio);
    }

    // Exact Join button on unified preview ("参加" / "Join" / "Join Meeting")
    if matches!(
        lower.as_str(),
        "join" | "join meeting" | "参加" | "ミーティングに参加"
    ) {
        return Some(ZoomButtonKind::JoinPreview);
    }

    // Zoom Workplace floating preview audio toggle (JP & EN)
    // Example JP ON:  "オーディオ,オフにする,現在ミュートを解除しています"
    // Example JP OFF: "オーディオ,オンにする,現在ミュートしています"
    if contains_any(
        &lower,
        &[
            "オーディオ,オフにする",
            "現在ミュートを解除",
            "audio, turn off",
            "currently unmuted",
            "オーディオをオフ",
        ],
    ) {
        return Some(ZoomButtonKind::MicCurrentlyOn);
    }
    if contains_any(
        &lower,
        &[
            "オーディオ,オンにする",
            "現在ミュートしています",
            "audio, turn on",
            "currently muted",
            "unmute",
            "ミュート解除",
            "ミュートを解除",
            "オーディオをオン",
        ],
    ) {
        return Some(ZoomButtonKind::MicCurrentlyOff);
    }
    if contains_any(&lower, &["mute", "ミュート"])
        && !contains_any(&lower, &["unmute", "解除", "デバイス", "device", "setting", "設定"])
    {
        return Some(ZoomButtonKind::MicCurrentlyOn);
    }

    // Zoom Workplace floating preview video toggle (JP & EN)
    // Example JP ON:  "ビデオ,オフにする,現在ビデオがオンになっています"
    // Example JP OFF: "ビデオ,オンにする,現在ビデオがオフになっています"
    if contains_any(
        &lower,
        &[
            "ビデオ,オフにする",
            "ビデオがオン",
            "video, turn off",
            "video is on",
            "stop video",
            "ビデオの停止",
            "ビデオを停止",
            "カメラをオフ",
        ],
    ) {
        return Some(ZoomButtonKind::VideoCurrentlyOn);
    }
    if contains_any(
        &lower,
        &[
            "ビデオ,オンにする",
            "ビデオがオフ",
            "video, turn on",
            "video is off",
            "start video",
            "ビデオの開始",
            "ビデオを開始",
            "カメラをオン",
        ],
    ) {
        return Some(ZoomButtonKind::VideoCurrentlyOff);
    }

    None
}

/// Open an online class URL and (for Zoom on Windows / macOS when enabled) watch for the pre-join preview
/// and computer-audio dialogs to apply the user's mic/video preferences and click Join.
pub fn join_online_class(url: &str, prefs: ZoomJoinPrefs, locale: &str) -> Result<(), String> {
    let clean = sanitize_online_url(Some(url)).ok_or_else(|| {
        crate::messages::invalid_class_url(locale).to_string()
    })?;
    let zoom = is_zoom_url(&clean);

    // Prefer direct zoommtg:// launch for Zoom links to skip the browser prompt; fall back to HTTPS.
    if let Some(direct) = to_zoom_direct_url(&clean) {
        if open_online_url(&direct, locale).is_err() {
            open_online_url(&clean, locale)?;
        }
    } else {
        open_online_url(&clean, locale)?;
    }

    if zoom && prefs.auto_confirm {
        spawn_confirm_watcher(prefs);
    }
    Ok(())
}

#[cfg(windows)]
fn spawn_confirm_watcher(prefs: ZoomJoinPrefs) {
    use std::sync::atomic::{AtomicBool, Ordering};

    static WATCHER_RUNNING: AtomicBool = AtomicBool::new(false);
    if WATCHER_RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    let _ = std::thread::Builder::new()
        .name("lectra-zoom-confirm".into())
        .spawn(move || {
            win_msaa::watch_and_confirm(prefs, std::time::Duration::from_secs(45));
            WATCHER_RUNNING.store(false, Ordering::SeqCst);
        });
}

#[cfg(target_os = "macos")]
fn spawn_confirm_watcher(prefs: ZoomJoinPrefs) {
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};

    // Never trigger an unexpected macOS permission error when Accessibility isn't granted yet.
    if !crate::permissions::accessibility_permission_granted() {
        return;
    }

    static WATCHER_RUNNING: AtomicBool = AtomicBool::new(false);
    if WATCHER_RUNNING
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }

    let mic_arg = if prefs.mic_muted { "mute" } else { "unmute" };
    let video_arg = if prefs.video_off { "off" } else { "on" };

    let _ = std::thread::Builder::new()
        .name("lectra-zoom-confirm-mac".into())
        .spawn(move || {
            let _ = Command::new("/usr/bin/osascript")
                .args(["-e", MACOS_ZOOM_CONFIRM_APPLESCRIPT, mic_arg, video_arg, "45"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            WATCHER_RUNNING.store(false, Ordering::SeqCst);
        });
}

#[cfg(target_os = "macos")]
const MACOS_ZOOM_CONFIRM_APPLESCRIPT: &str = r#"
on containsAny(txt, patterns)
    repeat with p in patterns
        if txt contains (p as text) then return true
    end repeat
    return false
end containsAny

on clickMatching(winRef, micPref, videoPref, adjustedPreview)
    set didAdjust to false
    set didJoin to false
    set didAudio to false
    set allBtns to {}
    try
        set allBtns to entire contents of winRef
    end try
    repeat with el in allBtns
        try
            if role of el is "AXButton" then
                set bName to ""
                try
                    set bName to (name of el) as text
                end try
                if bName is "" then
                    try
                        set bName to (description of el) as text
                    end try
                end if
                if bName is not "" then
                    -- Computer audio confirmation dialog
                    if my containsAny(bName, {"Join with Computer Audio", "コンピューターオーディオに参加", "コンピューター オーディオに参加", "コンピュータオーディオに参加", "コンピューターでオーディオに参加", "コンピュータでオーディオに参加"}) then
                        click el
                        set didAudio to true
                    -- Legacy video preview dialog
                    else if videoPref is "off" and my containsAny(bName, {"Join without Video", "ビデオなしで参加", "ビデオをオフにして参加"}) then
                        click el
                        set didJoin to true
                    else if videoPref is "on" and my containsAny(bName, {"Join with Video", "ビデオ付きで参加", "ビデオをオンにして参加"}) then
                        click el
                        set didJoin to true
                    -- Unified preview mic/video toggles before clicking Join
                    else if not adjustedPreview then
                        if micPref is "mute" and my containsAny(bName, {"オーディオ,オフにする", "現在ミュートを解除", "Audio, turn off", "currently unmuted", "Mute", "ミュート"}) and not my containsAny(bName, {"Unmute", "解除", "オンにする"}) then
                            click el
                            set didAdjust to true
                        else if micPref is "unmute" and my containsAny(bName, {"オーディオ,オンにする", "現在ミュートしています", "Audio, turn on", "currently muted", "Unmute", "ミュート解除", "ミュートを解除"}) then
                            click el
                            set didAdjust to true
                        else if videoPref is "off" and my containsAny(bName, {"ビデオ,オフにする", "ビデオがオン", "Video, turn off", "Stop Video", "ビデオの停止", "ビデオを停止"}) then
                            click el
                            set didAdjust to true
                        else if videoPref is "on" and my containsAny(bName, {"ビデオ,オンにする", "ビデオがオフ", "Video, turn on", "Start Video", "ビデオの開始", "ビデオを開始"}) then
                            click el
                            set didAdjust to true
                        end if
                    end if
                end if
            end if
        end try
    end repeat
    if (not didJoin) and (not didAdjust) then
        repeat with el in allBtns
            try
                if role of el is "AXButton" then
                    set bName to ""
                    try
                        set bName to (name of el) as text
                    end try
                    if bName is in {"Join", "Join Meeting", "参加", "ミーティングに参加"} then
                        click el
                        set didJoin to true
                        exit repeat
                    end if
                end if
            end try
        end repeat
    end if
    return {didAdjust, didJoin, didAudio}
end clickMatching

on run argv
    set micPref to item 1 of argv
    set videoPref to item 2 of argv
    set timeoutSec to (item 3 of argv) as integer
    set startEpoch to (current date)
    set adjustedPreview to false
    set joinedAudio to false
    set settleCount to 0

    repeat
        if ((current date) - startEpoch) > timeoutSec then exit repeat
        tell application "System Events"
            if exists process "zoom.us" then
                tell process "zoom.us"
                    set sawDialog to false
                    repeat with w in windows
                        set wTitle to ""
                        try
                            set wTitle to (name of w) as text
                        end try
                        if wTitle is not "Zoom Workplace" and wTitle is not "Zoom" then
                            set res to my clickMatching(w, micPref, videoPref, adjustedPreview)
                            if item 1 of res then
                                set adjustedPreview to true
                                set sawDialog to true
                            end if
                            if item 2 of res then set sawDialog to true
                            if item 3 of res then
                                set joinedAudio to true
                                set sawDialog to true
                            end if
                        end if
                    end repeat
                    if (not sawDialog) and joinedAudio then
                        set settleCount to settleCount + 1
                        if settleCount >= 6 then exit repeat
                    end if
                end tell
            end if
        end tell
        delay 0.5
    end repeat
end run
"#;

#[cfg(not(any(windows, target_os = "macos")))]
fn spawn_confirm_watcher(_prefs: ZoomJoinPrefs) {
    // Dialog auto-confirmation is implemented on Windows (MSAA) and macOS (Accessibility).
}

/// Native Windows MSAA (`IAccessible` / `oleacc.dll`) watcher for Zoom pre-join & audio dialogs.
///
/// Zoom Workplace's DirectUI windows (`VideoPreviewWndClass` / `VideoPreviewFitPanelClass`) expose
/// their buttons via MSAA rather than UIAutomation `TreeScope::Descendants`. Using native COM calls
/// avoids spawning PowerShell/C# compilers and clicks buttons via `accDoDefaultAction` with a
/// non-intrusive `PostMessageW(WM_LBUTTONDOWN/UP)` fallback that never moves the user's cursor.
#[cfg(windows)]
mod win_msaa {
    use super::{classify_zoom_button, ZoomButtonKind, ZoomJoinPrefs};
    use std::collections::HashSet;
    use std::ffi::c_void;
    use std::mem;
    use std::ptr;
    use std::time::{Duration, Instant};
    use windows_sys::core::{BSTR, GUID, HRESULT};
    use windows_sys::Win32::Foundation::{
        CloseHandle, SysFreeString, HWND, INVALID_HANDLE_VALUE, LPARAM, POINT, S_OK, WPARAM,
    };
    use windows_sys::Win32::Graphics::Gdi::ScreenToClient;
    use windows_sys::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Variant::{VariantClear, VARIANT, VT_DISPATCH, VT_I4};
    use windows_sys::Win32::UI::Accessibility::{
        AccessibleChildren, AccessibleObjectFromWindow, ROLE_SYSTEM_PUSHBUTTON,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowThreadProcessId, IsWindowVisible, PostMessageW,
        OBJID_CLIENT, WM_LBUTTONDOWN, WM_LBUTTONUP,
    };

    const CHILDID_SELF: i32 = 0;
    const STATE_SYSTEM_INVISIBLE: u32 = 0x0000_8000;
    const MK_LBUTTON: WPARAM = 0x0001;
    const IID_IACCESSIBLE: GUID = GUID::from_u128(0x618736e0_3c3d_11cf_810c_00aa00389b71);

    /// Raw COM vtable matching `IAccessible` (`oleacc.h`).
    #[repr(C)]
    struct IAccessibleVtbl {
        // IUnknown
        query_interface: unsafe extern "system" fn(*mut IAccessibleRaw, *const GUID, *mut *mut c_void) -> HRESULT,
        add_ref: unsafe extern "system" fn(*mut IAccessibleRaw) -> u32,
        release: unsafe extern "system" fn(*mut IAccessibleRaw) -> u32,
        // IDispatch
        get_type_info_count: *const c_void,
        get_type_info: *const c_void,
        get_ids_of_names: *const c_void,
        invoke: *const c_void,
        // IAccessible
        get_acc_parent: *const c_void,
        get_acc_child_count: unsafe extern "system" fn(*mut IAccessibleRaw, *mut i32) -> HRESULT,
        get_acc_child: *const c_void,
        get_acc_name: unsafe extern "system" fn(*mut IAccessibleRaw, VARIANT, *mut BSTR) -> HRESULT,
        get_acc_value: *const c_void,
        get_acc_description: *const c_void,
        get_acc_role: unsafe extern "system" fn(*mut IAccessibleRaw, VARIANT, *mut VARIANT) -> HRESULT,
        get_acc_state: unsafe extern "system" fn(*mut IAccessibleRaw, VARIANT, *mut VARIANT) -> HRESULT,
        get_acc_help: *const c_void,
        get_acc_help_topic: *const c_void,
        get_acc_keyboard_shortcut: *const c_void,
        get_acc_focus: *const c_void,
        get_acc_selection: *const c_void,
        get_acc_default_action: *const c_void,
        acc_select: *const c_void,
        acc_location: unsafe extern "system" fn(*mut IAccessibleRaw, *mut i32, *mut i32, *mut i32, *mut i32, VARIANT) -> HRESULT,
        acc_navigate: *const c_void,
        acc_hit_test: *const c_void,
        acc_do_default_action: unsafe extern "system" fn(*mut IAccessibleRaw, VARIANT) -> HRESULT,
    }

    #[repr(C)]
    struct IAccessibleRaw {
        vtbl: *const IAccessibleVtbl,
    }

    struct AccPtr(*mut IAccessibleRaw);

    impl AccPtr {
        fn add_ref(&self) -> Self {
            unsafe {
                ((*(*self.0).vtbl).add_ref)(self.0);
            }
            Self(self.0)
        }
    }

    impl Drop for AccPtr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    ((*(*self.0).vtbl).release)(self.0);
                }
            }
        }
    }

    fn variant_i4(val: i32) -> VARIANT {
        // SAFETY: zeroed VARIANT followed by setting vt = VT_I4 and lVal = val is valid.
        unsafe {
            let mut v: VARIANT = mem::zeroed();
            v.Anonymous.Anonymous.vt = VT_I4;
            v.Anonymous.Anonymous.Anonymous.lVal = val;
            v
        }
    }

    fn bstr_to_string(bstr: BSTR) -> String {
        if bstr.is_null() {
            return String::new();
        }
        unsafe {
            let mut len = 0usize;
            while *bstr.add(len) != 0 {
                len += 1;
            }
            let slice = std::slice::from_raw_parts(bstr, len);
            let s = String::from_utf16_lossy(slice);
            SysFreeString(bstr);
            s
        }
    }

    fn acc_name(acc: &AccPtr, child_id: i32) -> Option<String> {
        let mut bstr: BSTR = ptr::null_mut();
        let hr = unsafe { ((*(*acc.0).vtbl).get_acc_name)(acc.0, variant_i4(child_id), &mut bstr) };
        if hr == S_OK && !bstr.is_null() {
            Some(bstr_to_string(bstr))
        } else {
            if !bstr.is_null() {
                unsafe { SysFreeString(bstr) };
            }
            None
        }
    }

    fn acc_i4_prop(
        f: unsafe extern "system" fn(*mut IAccessibleRaw, VARIANT, *mut VARIANT) -> HRESULT,
        acc: &AccPtr,
        child_id: i32,
    ) -> Option<i32> {
        unsafe {
            let mut v: VARIANT = mem::zeroed();
            let hr = f(acc.0, variant_i4(child_id), &mut v);
            let out = if hr == S_OK && v.Anonymous.Anonymous.vt == VT_I4 {
                Some(v.Anonymous.Anonymous.Anonymous.lVal)
            } else {
                None
            };
            let _ = VariantClear(&mut v);
            out
        }
    }

    fn acc_role(acc: &AccPtr, child_id: i32) -> Option<i32> {
        let f = unsafe { (*(*acc.0).vtbl).get_acc_role };
        acc_i4_prop(f, acc, child_id)
    }

    fn acc_state(acc: &AccPtr, child_id: i32) -> i32 {
        let f = unsafe { (*(*acc.0).vtbl).get_acc_state };
        acc_i4_prop(f, acc, child_id).unwrap_or(0)
    }

    fn acc_location(acc: &AccPtr, child_id: i32) -> Option<(i32, i32, i32, i32)> {
        let (mut l, mut t, mut w, mut h) = (0, 0, 0, 0);
        let hr = unsafe {
            ((*(*acc.0).vtbl).acc_location)(acc.0, &mut l, &mut t, &mut w, &mut h, variant_i4(child_id))
        };
        if hr == S_OK && w > 0 && h > 0 {
            Some((l, t, w, h))
        } else {
            None
        }
    }

    struct FoundButton {
        hwnd: HWND,
        acc: AccPtr,
        child_id: i32,
        kind: ZoomButtonKind,
        rect: Option<(i32, i32, i32, i32)>,
    }

    fn click_button(btn: &FoundButton) -> bool {
        // First try MSAA default action.
        let hr = unsafe {
            ((*(*btn.acc.0).vtbl).acc_do_default_action)(btn.acc.0, variant_i4(btn.child_id))
        };
        if hr == S_OK {
            return true;
        }
        // Fallback: post a direct left-click to the button's screen-center mapped into HWND client space
        // (Zoom Workplace DirectUI buttons often leave accDefaultAction empty).
        let Some((l, t, w, h)) = btn.rect else {
            return false;
        };
        let mut pt = POINT {
            x: l + w / 2,
            y: t + h / 2,
        };
        unsafe {
            if ScreenToClient(btn.hwnd, &mut pt) == 0 {
                return false;
            }
            let lp = (((pt.y as u32) & 0xFFFF) << 16 | ((pt.x as u32) & 0xFFFF)) as isize as LPARAM;
            let _ = PostMessageW(btn.hwnd, WM_LBUTTONDOWN, MK_LBUTTON, lp);
            std::thread::sleep(Duration::from_millis(35));
            let _ = PostMessageW(btn.hwnd, WM_LBUTTONUP, 0, lp);
        }
        true
    }

    fn collect_buttons_recursive(hwnd: HWND, acc: &AccPtr, depth: usize, out: &mut Vec<FoundButton>) {
        if depth > 7 {
            return;
        }
        let state = acc_state(acc, CHILDID_SELF) as u32;
        if (state & STATE_SYSTEM_INVISIBLE) != 0 {
            return;
        }
        if acc_role(acc, CHILDID_SELF) == Some(ROLE_SYSTEM_PUSHBUTTON as i32) {
            if let Some(name) = acc_name(acc, CHILDID_SELF) {
                if let Some(kind) = classify_zoom_button(&name) {
                    out.push(FoundButton {
                        hwnd,
                        acc: acc.add_ref(),
                        child_id: CHILDID_SELF,
                        kind,
                        rect: acc_location(acc, CHILDID_SELF),
                    });
                }
            }
        }
        let mut count = 0i32;
        let hr = unsafe { ((*(*acc.0).vtbl).get_acc_child_count)(acc.0, &mut count) };
        if hr != S_OK || count <= 0 || count > 256 {
            return;
        }
        let mut children: Vec<VARIANT> = (0..count).map(|_| unsafe { mem::zeroed() }).collect();
        let mut obtained = 0i32;
        let hr = unsafe {
            AccessibleChildren(
                acc.0 as *mut c_void,
                0,
                count,
                children.as_mut_ptr(),
                &mut obtained,
            )
        };
        if hr != S_OK && obtained <= 0 {
            for v in &mut children {
                unsafe { let _ = VariantClear(v); }
            }
            return;
        }
        let n = (obtained as usize).min(children.len());
        for child_var in &mut children[..n] {
            unsafe {
                let vt = child_var.Anonymous.Anonymous.vt;
                if vt == VT_DISPATCH {
                    let disp = child_var.Anonymous.Anonymous.Anonymous.pdispVal;
                    if !disp.is_null() {
                        let mut child_acc: *mut c_void = ptr::null_mut();
                        let qi = ((*(*(disp as *mut IAccessibleRaw)).vtbl).query_interface)(
                            disp as *mut IAccessibleRaw,
                            &IID_IACCESSIBLE,
                            &mut child_acc,
                        );
                        if qi == S_OK && !child_acc.is_null() {
                            let wrapped = AccPtr(child_acc as *mut IAccessibleRaw);
                            collect_buttons_recursive(hwnd, &wrapped, depth + 1, out);
                        }
                    }
                } else if vt == VT_I4 {
                    let cid = child_var.Anonymous.Anonymous.Anonymous.lVal;
                    if cid > 0 {
                        let cstate = acc_state(acc, cid) as u32;
                        if (cstate & STATE_SYSTEM_INVISIBLE) == 0
                            && acc_role(acc, cid) == Some(ROLE_SYSTEM_PUSHBUTTON as i32)
                        {
                            if let Some(name) = acc_name(acc, cid) {
                                if let Some(kind) = classify_zoom_button(&name) {
                                    out.push(FoundButton {
                                        hwnd,
                                        acc: acc.add_ref(),
                                        child_id: cid,
                                        kind,
                                        rect: acc_location(acc, cid),
                                    });
                                }
                            }
                        }
                    }
                }
                let _ = VariantClear(child_var);
            }
        }
    }

    fn zoom_pids() -> HashSet<u32> {
        let mut pids = HashSet::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE || snap.is_null() {
                return pids;
            }
            let mut pe: PROCESSENTRY32W = mem::zeroed();
            pe.dwSize = mem::size_of::<PROCESSENTRY32W>() as u32;
            if Process32FirstW(snap, &mut pe) != 0 {
                loop {
                    let len = pe.szExeFile.iter().position(|&c| c == 0).unwrap_or(pe.szExeFile.len());
                    let exe = String::from_utf16_lossy(&pe.szExeFile[..len]).to_ascii_lowercase();
                    if exe == "zoom.exe" {
                        pids.insert(pe.th32ProcessID);
                    }
                    if Process32NextW(snap, &mut pe) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snap);
        }
        pids
    }

    struct ZoomWindow {
        hwnd: HWND,
        class_name: String,
    }

    fn enumerate_zoom_windows(pids: &HashSet<u32>) -> Vec<ZoomWindow> {
        struct Ctx<'a> {
            pids: &'a HashSet<u32>,
            out: Vec<ZoomWindow>,
        }
        unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> i32 {
            let ctx = &mut *(lparam as *mut Ctx<'_>);
            if IsWindowVisible(hwnd) == 0 {
                return 1;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if !ctx.pids.contains(&pid) {
                return 1;
            }
            let mut buf = [0u16; 128];
            let n = GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
            if n <= 0 {
                return 1;
            }
            let class_name = String::from_utf16_lossy(&buf[..n as usize]);
            ctx.out.push(ZoomWindow { hwnd, class_name });
            1
        }
        let mut ctx = Ctx {
            pids,
            out: Vec::new(),
        };
        unsafe {
            EnumWindows(Some(cb), &mut ctx as *mut Ctx<'_> as LPARAM);
        }
        ctx.out
    }

    fn buttons_for_window(hwnd: HWND) -> Vec<FoundButton> {
        let mut raw: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            AccessibleObjectFromWindow(
                hwnd,
                OBJID_CLIENT as u32,
                &IID_IACCESSIBLE,
                &mut raw,
            )
        };
        if hr != S_OK || raw.is_null() {
            return Vec::new();
        }
        let acc = AccPtr(raw as *mut IAccessibleRaw);
        let mut out = Vec::new();
        collect_buttons_recursive(hwnd, &acc, 0, &mut out);
        out
    }

    pub fn watch_and_confirm(prefs: ZoomJoinPrefs, timeout: Duration) {
        let com_ok = unsafe { CoInitializeEx(ptr::null(), COINIT_APARTMENTTHREADED as u32) };
        let should_uninit = com_ok == S_OK || com_ok == 1; // S_OK or S_FALSE

        let deadline = Instant::now() + timeout;
        let mut preview_join_clicked_at: Option<Instant> = None;
        let mut audio_join_clicked = false;
        let mut mic_toggled_at: Option<Instant> = None;
        let mut video_toggled_at: Option<Instant> = None;
        let mut meeting_seen_at: Option<Instant> = None;
        let mut meeting_mic_checked = false;

        while Instant::now() < deadline {
            let pids = zoom_pids();
            if pids.is_empty() {
                std::thread::sleep(Duration::from_millis(450));
                continue;
            }
            let windows = enumerate_zoom_windows(&pids);

            let mut preview_win: Option<HWND> = None;
            let mut fit_panel_win: Option<HWND> = None;
            let mut meeting_win: Option<HWND> = None;
            let mut other_dialog_wins: Vec<HWND> = Vec::new();

            for w in &windows {
                match w.class_name.as_str() {
                    "VideoPreviewWndClass" => preview_win = Some(w.hwnd),
                    "VideoPreviewFitPanelClass" => fit_panel_win = Some(w.hwnd),
                    "ZPContentViewWndClass" | "ConfMultiTabContentWndClass" => {
                        meeting_win = Some(w.hwnd);
                    }
                    // Skip the main Zoom Workplace lobby window.
                    "ZPPTMainFrmWndClassEx" | "CRoundedCornerMaskWindow" => {}
                    _ => other_dialog_wins.push(w.hwnd),
                }
            }

            // 1) Zoom Workplace pre-join preview (`VideoPreviewFitPanelClass` + `VideoPreviewWndClass`)
            let has_preview = preview_win.is_some();
            if let Some(p_hwnd) = preview_win {
                let mut panel_btns = fit_panel_win.map(buttons_for_window).unwrap_or_default();
                let preview_btns = buttons_for_window(p_hwnd);
                panel_btns.extend(preview_btns);

                // First adjust mic & video toggles to match user preferences before clicking Join.
                let mut needs_adjustment = false;
                let now = Instant::now();
                let mic_cooldown_ok = mic_toggled_at.is_none_or(|t| now.duration_since(t) >= Duration::from_millis(900));
                let vid_cooldown_ok = video_toggled_at.is_none_or(|t| now.duration_since(t) >= Duration::from_millis(900));

                for btn in &panel_btns {
                    match btn.kind {
                        ZoomButtonKind::MicCurrentlyOn if prefs.mic_muted => {
                            needs_adjustment = true;
                            if mic_cooldown_ok && click_button(btn) {
                                mic_toggled_at = Some(now);
                            }
                        }
                        ZoomButtonKind::MicCurrentlyOff if !prefs.mic_muted => {
                            needs_adjustment = true;
                            if mic_cooldown_ok && click_button(btn) {
                                mic_toggled_at = Some(now);
                            }
                        }
                        ZoomButtonKind::VideoCurrentlyOn if prefs.video_off => {
                            needs_adjustment = true;
                            if vid_cooldown_ok && click_button(btn) {
                                video_toggled_at = Some(now);
                            }
                        }
                        ZoomButtonKind::VideoCurrentlyOff if !prefs.video_off => {
                            needs_adjustment = true;
                            if vid_cooldown_ok && click_button(btn) {
                                video_toggled_at = Some(now);
                            }
                        }
                        _ => {}
                    }
                }

                // Wait briefly after toggling so Zoom updates its internal state before clicking Join.
                if needs_adjustment {
                    std::thread::sleep(Duration::from_millis(350));
                    continue;
                }

                // Click Join button (retry after 2.5s if window is still open).
                let join_cooldown_ok = preview_join_clicked_at
                    .is_none_or(|t| now.duration_since(t) >= Duration::from_millis(2500));
                if join_cooldown_ok {
                    let legacy_target = if prefs.video_off {
                        panel_btns.iter().find(|b| b.kind == ZoomButtonKind::JoinWithoutVideo)
                    } else {
                        panel_btns.iter().find(|b| b.kind == ZoomButtonKind::JoinWithVideo)
                    };
                    let join_btn = legacy_target
                        .or_else(|| panel_btns.iter().find(|b| b.kind == ZoomButtonKind::JoinPreview));
                    if let Some(btn) = join_btn {
                        if click_button(btn) {
                            preview_join_clicked_at = Some(now);
                            std::thread::sleep(Duration::from_millis(500));
                            continue;
                        }
                    }
                }
            }

            // 2) Legacy preview / "Join with Computer Audio" dialogs
            let mut has_audio_dialog = false;
            for dlg_hwnd in other_dialog_wins {
                let btns = buttons_for_window(dlg_hwnd);
                if let Some(audio_btn) = btns.iter().find(|b| b.kind == ZoomButtonKind::JoinComputerAudio) {
                    has_audio_dialog = true;
                    if !audio_join_clicked && click_button(audio_btn) {
                        audio_join_clicked = true;
                        std::thread::sleep(Duration::from_millis(500));
                    }
                    continue;
                }
                let legacy_join = if prefs.video_off {
                    btns.iter().find(|b| b.kind == ZoomButtonKind::JoinWithoutVideo)
                } else {
                    btns.iter().find(|b| b.kind == ZoomButtonKind::JoinWithVideo)
                };
                if let Some(btn) = legacy_join {
                    if preview_join_clicked_at.is_none() && click_button(btn) {
                        preview_join_clicked_at = Some(Instant::now());
                        std::thread::sleep(Duration::from_millis(500));
                    }
                }
            }

            // 3) Once inside the active meeting window with no dialogs remaining, verify mic once & exit.
            if let Some(m_hwnd) = meeting_win {
                if !has_preview && !has_audio_dialog {
                    let seen = *meeting_seen_at.get_or_insert_with(Instant::now);
                    if !meeting_mic_checked && seen.elapsed() >= Duration::from_secs(2) {
                        meeting_mic_checked = true;
                        let m_btns = buttons_for_window(m_hwnd);
                        let target = if prefs.mic_muted {
                            m_btns.iter().find(|b| b.kind == ZoomButtonKind::MicCurrentlyOn)
                        } else {
                            m_btns.iter().find(|b| b.kind == ZoomButtonKind::MicCurrentlyOff)
                        };
                        if let Some(btn) = target {
                            let _ = click_button(btn);
                        }
                    }
                    if seen.elapsed() >= Duration::from_secs(5) {
                        break;
                    }
                }
            }

            std::thread::sleep(Duration::from_millis(400));
        }

        if should_uninit {
            unsafe { CoUninitialize() };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn converts_zoom_https_join_links_to_zoommtg() {
        assert_eq!(
            to_zoom_direct_url("https://us02web.zoom.us/j/12345678901?pwd=AbCdEf123"),
            Some("zoommtg://zoom.us/join?action=join&confno=12345678901&pwd=AbCdEf123".into())
        );
        assert_eq!(
            to_zoom_direct_url("https://zoom.us/j/9876543210"),
            Some("zoommtg://zoom.us/join?action=join&confno=9876543210".into())
        );
        assert_eq!(
            to_zoom_direct_url("https://univ.zoom.us/j/1234567890?from=addon&pwd=xyz#success"),
            Some("zoommtg://zoom.us/join?action=join&confno=1234567890&pwd=xyz".into())
        );
        assert_eq!(
            to_zoom_direct_url("zoommtg://zoom.us/join?confno=1234567890"),
            Some("zoommtg://zoom.us/join?confno=1234567890".into())
        );
    }

    #[test]
    fn leaves_non_zoom_or_non_join_urls_unchanged() {
        assert_eq!(to_zoom_direct_url("https://meet.google.com/abc-defg-hij"), None);
        assert_eq!(to_zoom_direct_url("https://teams.microsoft.com/l/meetup-join/123"), None);
        assert_eq!(to_zoom_direct_url("https://zoom.us/my/personalroom"), None);
        assert_eq!(to_zoom_direct_url("https://evil-zoom.us.example.com/j/1234567890"), None);
        assert!(!is_zoom_url("https://evil-zoom.us.example.com/j/1234567890"));
        assert!(is_zoom_url("https://us06web.zoom.us/j/1234567890"));
        assert!(is_zoom_url("https://zoom.us/test"));
    }

    #[test]
    fn prefs_default_to_muted_and_video_off() {
        let s = AppSettings::default();
        let prefs = ZoomJoinPrefs::from_settings(&s);
        assert!(prefs.auto_confirm);
        assert!(prefs.mic_muted);
        assert!(prefs.video_off);
    }

    #[test]
    fn classifies_zoom_workplace_msaa_buttons_in_ja_and_en() {
        assert_eq!(
            classify_zoom_button("オーディオ,オフにする,現在ミュートを解除しています"),
            Some(ZoomButtonKind::MicCurrentlyOn)
        );
        assert_eq!(
            classify_zoom_button("オーディオ,オンにする,現在ミュートしています"),
            Some(ZoomButtonKind::MicCurrentlyOff)
        );
        assert_eq!(
            classify_zoom_button("ビデオ,オフにする,現在ビデオがオンになっています"),
            Some(ZoomButtonKind::VideoCurrentlyOn)
        );
        assert_eq!(
            classify_zoom_button("ビデオ,オンにする,現在ビデオがオフになっています"),
            Some(ZoomButtonKind::VideoCurrentlyOff)
        );
        assert_eq!(classify_zoom_button("参加"), Some(ZoomButtonKind::JoinPreview));
        assert_eq!(classify_zoom_button("Join"), Some(ZoomButtonKind::JoinPreview));
        assert_eq!(
            classify_zoom_button("コンピューターでオーディオに参加"),
            Some(ZoomButtonKind::JoinComputerAudio)
        );
        assert_eq!(
            classify_zoom_button("参加時にこのプレビューを常に表示する の詳細情報"),
            None
        );
        assert_eq!(classify_zoom_button("サインイン"), None);
    }
}
