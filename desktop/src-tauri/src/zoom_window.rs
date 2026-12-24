//! Zoom meeting detection from window titles, plus course auto-matching.
//!
//! Detection is read-only and passive: it enumerates window metadata with CoreGraphics
//! `CGWindowListCopyWindowInfo` on macOS, `EnumWindows` on Windows, and `/proc` plus `wmctrl` (when
//! installed) on Linux. No Automation/AppleScript prompt is involved. On Windows only the meeting
//! window classes count as a meeting; on macOS only normal-level windows do, and titles other than
//! "Zoom Meeting" only while Zoom's meeting helper process runs. On macOS window
//! *titles* of other apps are only visible with Screen Recording permission; without it Zoom is
//! still detected as running (owner name is always visible) and a `note` explains why the
//! meeting title is unknown. Zoom merely being open (home/lobby/settings windows) never counts as
//! being in a meeting, so it can never trigger recording on its own.

use crate::models::Course;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ZoomWindowStatus {
    pub zoom_running: bool,
    pub in_meeting: bool,
    /// Some meeting window exists, hidden ones and ones next to a pre-join window included. Keeps
    /// an automatic recording going.
    #[serde(skip)]
    pub meeting_open: bool,
    /// `in_meeting` with a meeting window on screen: only this starts an automatic recording.
    #[serde(skip)]
    pub can_start: bool,
    pub raw_window_title: Option<String>,
    pub suggested_title: Option<String>,
    pub matched_course_id: Option<String>,
    pub matched_course_name: Option<String>,
    /// `"core_graphics"` on macOS, `"win32_windows"` on Windows, `"x11_wmctrl"` or `"linux_proc"`
    /// (no titles) on Linux, `"unsupported"` elsewhere.
    pub detection_method: String,
    pub note: Option<String>,
    /// True where Lectra can record the Zoom audio itself (see `audio_capture_supported_here`).
    pub audio_capture_supported: bool,
}

/// One window as reported by the OS: owning process name and (possibly hidden) title.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowInfo {
    pub owner: String,
    pub title: Option<String>,
    /// Keeps a recording going but never starts one: a meeting window that is not on screen, or a
    /// breakout room transition screen (only Windows reports either).
    pub sustain_only: bool,
}

/// Process / owner names accepted as the Zoom desktop client.
const ZOOM_OWNERS: &[&str] = &["zoom.us", "zoom workplace", "zoom"];

/// Titles of Zoom windows that exist without an active meeting (lobby, home, settings, panels).
const NON_MEETING_TITLES: &[&str] = &[
    "zoom",
    "zoom.us",
    "zoom workplace",
    "zoom cloud meetings",
    "zoom meetings",
    "settings",
    "設定",
    "home",
    "ホーム",
    "chat",
    "チャット",
    "team chat",
    "contacts",
    "連絡先",
    "meetings",
    "ミーティング",
    "whiteboards",
    "notifications",
    "mail",
    "calendar",
    "docs",
    "clips",
    "notes",
    "my notes",
    "マイノート",
    "zoomクライアントヘルスチェック",
    "apps",
    "sign in",
    "サインイン",
    "login",
    "participants",
    "参加者",
    "join meeting",
    "ミーティングに参加",
    "schedule meeting",
    "ミーティングをスケジュール",
    "waiting room",
    "待機室",
];

/// Generic meeting window titles: definitely a meeting, but they carry no lecture name.
const GENERIC_MEETING_TITLES: &[&str] = &[
    "zoom meeting",
    "zoom webinar",
    "zoom ミーティング",
    "zoomミーティング",
    "zoom ウェビナー",
    "zoomウェビナー",
    "meeting",
    "webinar",
];

/// Trailing app-name suffixes stripped from titles (compared case-insensitively).
const TITLE_SUFFIXES: &[&str] = &[
    " - zoom workplace",
    " | zoom workplace",
    " – zoom workplace",
    " — zoom workplace",
    " - zoom meeting",
    " | zoom meeting",
    " - zoom",
    " | zoom",
    " – zoom",
    " — zoom",
    " - zoom.us",
    " | zoom.us",
];

fn is_zoom_owner(owner: &str) -> bool {
    let o = owner.trim().to_lowercase();
    ZOOM_OWNERS.contains(&o.as_str())
}

/// Strip repeated trailing " - Zoom" style suffixes and surrounding whitespace.
fn strip_zoom_suffixes(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    loop {
        let lower = s.to_lowercase();
        let Some(suffix) = TITLE_SUFFIXES.iter().find(|suf| lower.ends_with(*suf)) else {
            break;
        };
        // Suffixes are ASCII apart from the dash, and `to_lowercase` keeps byte lengths for
        // these characters, so the cut is on a char boundary; checked anyway.
        let cut = s.len() - suffix.len();
        if !s.is_char_boundary(cut) {
            break;
        }
        s.truncate(cut);
        s = s.trim_end().to_string();
    }
    s
}

fn is_internal_window(lower: &str) -> bool {
    // Zoom's helper windows ("zoom share toolbar window", "zoom floating video window", ...).
    lower.ends_with(" window") || (lower.starts_with("zoom - ") && lower.ends_with("account"))
}

fn is_prejoin_window(raw: &str) -> bool {
    let title = strip_zoom_suffixes(raw).to_lowercase();
    title.starts_with("video_preview") || matches!(title.as_str(),
        "video preview" | "ビデオプレビュー" | "ビデオ プレビュー" | "join meeting" |
        "ミーティングに参加" | "waiting room" | "待機室")
}

/// Classify a Zoom window title. Returns the cleaned meeting/lecture title when the window
/// belongs to an active meeting, and `None` for lobby/idle/settings/helper windows (so Zoom
/// merely running never triggers meeting detection).
pub fn classify_zoom_window_title(raw: &str) -> Option<String> {
    let cleaned = strip_zoom_suffixes(raw);
    let lower = cleaned.to_lowercase();
    if lower.is_empty() || NON_MEETING_TITLES.contains(&lower.as_str()) || is_internal_window(&lower) || is_prejoin_window(&cleaned) {
        return None;
    }
    Some(cleaned)
}

/// Title of a macOS Zoom window as far as meeting detection may use it. Zoom keeps helper windows
/// (toasts, share picker, notes, health check, ...) alive, even hidden: only a normal-level window
/// (`layer` 0) can be the meeting, and a title that does not itself say "Zoom Meeting" counts only
/// while Zoom's meeting helper process runs. Pre-join titles are kept: they suppress auto-start.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn macos_window_title(title: String, layer: i64, meeting_host_running: bool) -> String {
    let keep = is_prejoin_window(&title)
        || (layer == 0 && (meeting_host_running || is_generic_meeting_title(&strip_zoom_suffixes(&title))));
    if keep { title } else { String::new() }
}

/// True for titles such as "Zoom Meeting" that indicate a meeting but carry no lecture name.
pub fn is_generic_meeting_title(title: &str) -> bool {
    let lower = title.trim().to_lowercase();
    GENERIC_MEETING_TITLES.contains(&lower.as_str())
}

/// Normalize for matching: lowercase, full-width ASCII -> half-width, whitespace removed.
fn normalize(s: &str) -> String {
    s.chars()
        .filter_map(|c| {
            let c = match c as u32 {
                0xFF01..=0xFF5E => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
                _ => c,
            };
            (!c.is_whitespace()).then_some(c)
        })
        .flat_map(char::to_lowercase)
        .collect()
}

/// Match a meeting title to a course: course `name` first, then `code`, then `tags`
/// (case-insensitive, full/half-width tolerant substring match; Japanese works as-is). Among
/// matches of the same kind the longest key wins. Returns `(course_id, course_name)`.
pub fn match_course_for_title(title: &str, courses: &[Course]) -> Option<(String, String)> {
    let t = normalize(title);
    if t.is_empty() || is_generic_meeting_title(title) {
        return None;
    }
    let key_matches = |key: &str| {
        let k = normalize(key);
        // Single characters (e.g. a tag "A") would match almost anything.
        (k.chars().count() >= 2 && t.contains(&k)).then(|| k.chars().count())
    };
    let best = |score: &dyn Fn(&Course) -> Option<usize>| {
        courses
            .iter()
            .filter_map(|c| score(c).map(|n| (n, c)))
            .max_by_key(|(n, _)| *n)
            .map(|(_, c)| (c.course_id.clone(), c.name.clone()))
    };
    best(&|c: &Course| key_matches(&c.name))
        .or_else(|| best(&|c: &Course| c.code.as_deref().and_then(key_matches)))
        .or_else(|| best(&|c: &Course| c.tags.iter().filter_map(|tag| key_matches(tag)).max()))
}

/// Whether Zoom-only process audio capture is supported on the running OS.
pub fn audio_capture_supported_here() -> bool {
    #[cfg(any(windows, target_os = "macos"))]
    {
        true
    }
    #[cfg(target_os = "linux")]
    {
        linux::has_pulse_tools()
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        false
    }
}

/// Build the status from a window list (pure; the platform layer only supplies `windows`).
/// `titles_readable` is the Screen Recording preflight result (`None` = unknown).
pub fn summarize_zoom_windows(
    windows: &[WindowInfo],
    courses: &[Course],
    titles_readable: Option<bool>,
    detection_method: &str,
) -> ZoomWindowStatus {
    let zoom: Vec<&WindowInfo> = windows.iter().filter(|w| is_zoom_owner(&w.owner)).collect();
    let zoom_running = !zoom.is_empty();
    let any_title = zoom.iter().any(|w| w.title.as_deref().is_some_and(|t| !t.trim().is_empty()));

    let meetings: Vec<(&str, String)> = zoom
        .iter()
        .filter_map(|w| w.title.as_deref())
        .filter_map(|raw| classify_zoom_window_title(raw).map(|clean| (raw, clean)))
        .collect();
    // Prefer a specific lecture title over a generic "Zoom Meeting" window.
    let has_prejoin = zoom.iter().any(|w| w.title.as_deref().is_some_and(is_prejoin_window));
    let chosen = if has_prejoin {
        None
    } else {
        meetings.iter()
            .find(|(_, clean)| !is_generic_meeting_title(clean))
            .or_else(|| meetings.first())
    };

    let meeting_open = !meetings.is_empty();
    let can_start = chosen.is_some()
        && zoom.iter().any(|w| !w.sustain_only && w.title.as_deref().is_some_and(|t| classify_zoom_window_title(t).is_some()));
    let matched = chosen.and_then(|(_, clean)| match_course_for_title(clean, courses));
    let note = if !zoom_running {
        None
    } else if !any_title && titles_readable != Some(true) {
        Some(
            "Zoom is running but its window titles are hidden. Allow Lectra in System Settings > Privacy & Security > Screen Recording to detect meetings automatically. / Zoom のウィンドウ名を読み取れません。会議を自動検出するには、システム設定 > プライバシーとセキュリティ > 画面収録 で Lectra を許可してください。"
                .to_string(),
        )
    } else if chosen.is_none() {
        Some("Zoom is open but not in a meeting. / Zoom は起動していますが会議中ではありません。".to_string())
    } else if chosen.is_some_and(|(_, c)| is_generic_meeting_title(c)) {
        Some("In a Zoom meeting, but the window title has no lecture name. / 会議中ですが、ウィンドウ名に講義名が含まれていません。".to_string())
    } else {
        None
    };

    ZoomWindowStatus {
        zoom_running,
        in_meeting: chosen.is_some(),
        meeting_open,
        can_start,
        raw_window_title: chosen.map(|(raw, _)| (*raw).to_string()),
        suggested_title: chosen.map(|(_, clean)| clean.clone()),
        matched_course_id: matched.as_ref().map(|m| m.0.clone()),
        matched_course_name: matched.map(|m| m.1),
        detection_method: detection_method.into(),
        note,
        audio_capture_supported: audio_capture_supported_here(),
    }
}

/// Probe the current Zoom windows (blocking but fast; call from `spawn_blocking`).
pub fn detect_zoom_meeting(courses: &[Course]) -> ZoomWindowStatus {
    #[cfg(target_os = "macos")]
    {
        let windows = macos::list_windows();
        let readable = macos::screen_capture_preflight();
        summarize_zoom_windows(&windows, courses, Some(readable), "core_graphics")
    }
    #[cfg(windows)]
    {
        // Window titles of other processes are always readable on Windows.
        summarize_zoom_windows(&win::list_zoom_windows(), courses, Some(true), "win32_windows")
    }
    #[cfg(target_os = "linux")]
    {
        let (windows, method, readable) = linux::list_zoom_windows();
        summarize_zoom_windows(&windows, courses, readable, method)
    }
    #[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
    {
        let mut s = summarize_zoom_windows(&[], courses, None, "unsupported");
        s.note = Some("Zoom window detection is only available on macOS, Windows and Linux. / Zoom の検出は macOS・Windows・Linux 対応です。".into());
        s
    }
}

/// One running process (Windows Toolhelp snapshot; pure data so selection is testable anywhere).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessEntry {
    pub pid: u32,
    pub parent_pid: u32,
    pub exe: String,
}

/// Executable name of the Zoom Workplace desktop client on Windows.
pub const ZOOM_EXE_WINDOWS: &str = "zoom.exe";

/// Window class of the Zoom meeting window on Windows (present only while in a meeting).
pub const ZOOM_MEETING_WINDOW_CLASS: &str = "ZPContentViewWndClass";

/// Meeting window class used by current Zoom Workplace builds (title "Zoom ミーティング").
pub const ZOOM_MEETING_TAB_WINDOW_CLASS: &str = "ConfMultiTabContentWndClass";

/// Screens Zoom shows while moving to or from a breakout room, when the meeting window may be gone.
const ZOOM_BREAKOUT_TRANSITION_CLASSES: [&str; 2] = ["zWaitingBOAnimationWnd", "zNewBOAnimationWnd"];

pub fn is_breakout_transition_class(class: &str) -> bool {
    ZOOM_BREAKOUT_TRANSITION_CLASSES.iter().any(|c| class.eq_ignore_ascii_case(c))
}

fn is_meeting_window_class(class: &str) -> bool {
    [ZOOM_MEETING_WINDOW_CLASS, ZOOM_MEETING_TAB_WINDOW_CLASS]
        .iter()
        .any(|c| class.eq_ignore_ascii_case(c))
}

/// The root `Zoom.exe` process: the one whose parent is not itself a `Zoom.exe`. Capturing its
/// process tree covers every Zoom helper process that renders meeting audio. Lowest PID wins
/// when several independent roots exist (deterministic).
pub fn pick_zoom_root_pid(procs: &[ProcessEntry]) -> Option<u32> {
    let is_zoom = |p: &ProcessEntry| p.exe.eq_ignore_ascii_case(ZOOM_EXE_WINDOWS);
    let zoom_pids: Vec<u32> = procs.iter().filter(|p| is_zoom(p)).map(|p| p.pid).collect();
    procs
        .iter()
        .filter(|p| is_zoom(p) && !zoom_pids.contains(&p.parent_pid))
        .map(|p| p.pid)
        .min()
}

/// Only the known meeting class can supply a meeting title on Windows. Keep pre-join markers
/// from either the title or the class so the window list can suppress auto-start.
///
/// Zoom hides the meeting window while the meeting goes on (minimised to the floating video, or
/// screen sharing). A hidden window of the meeting class still counts as long as Zoom has named it
/// after a meeting: the windows Zoom keeps preloaded after leaving are called just "Zoom
/// Workplace". Other hidden windows are ignored.
pub fn windows_window_title(title: &str, class: &str, visible: bool) -> String {
    if !visible {
        let meeting = is_meeting_window_class(class) && classify_zoom_window_title(title).is_some();
        return if meeting { title.to_string() } else { String::new() };
    }
    if is_breakout_transition_class(class) {
        "Zoom Meeting".to_string()
    } else if is_prejoin_window(title) {
        title.to_string()
    } else if is_prejoin_window(class) {
        class.to_string()
    } else if !is_meeting_window_class(class) {
        String::new()
    } else if classify_zoom_window_title(title).is_none() {
        "Zoom Meeting".to_string()
    } else {
        title.to_string()
    }
}

/// PID of the running Zoom client whose audio may be captured, if Zoom is running.
#[cfg(windows)]
pub fn find_zoom_pid() -> Option<u32> {
    pick_zoom_root_pid(&win::processes())
}

/// PID of the running Zoom client on macOS (used to scope Core Audio Process Tap).
#[cfg(target_os = "macos")]
pub fn find_zoom_pid() -> Option<u32> {
    macos::find_zoom_pid()
}

/// PID of the running Zoom client on Linux (from `/proc`).
#[cfg(target_os = "linux")]
pub fn find_zoom_pid() -> Option<u32> {
    pick_linux_zoom_root_pid(&linux::processes())
}

#[cfg(target_os = "linux")]
pub(crate) fn linux_zoom_pids() -> Vec<u32> {
    linux::processes()
        .into_iter()
        .filter(|p| is_linux_zoom_exe(&p.exe))
        .map(|p| p.pid)
        .collect()
}

#[cfg(any(target_os = "linux", test))]
fn is_linux_zoom_exe(exe: &str) -> bool {
    let lower = exe.trim().to_ascii_lowercase();
    matches!(lower.as_str(), "zoom" | "zoom.real" | "zoomlauncher" | "zoom-workplace")
}

/// Root Zoom process on Linux (lowest PID whose parent is not also Zoom). Pure, for tests.
#[cfg(any(target_os = "linux", test))]
pub fn pick_linux_zoom_root_pid(procs: &[ProcessEntry]) -> Option<u32> {
    let zoom_pids: Vec<u32> = procs.iter().filter(|p| is_linux_zoom_exe(&p.exe)).map(|p| p.pid).collect();
    procs
        .iter()
        .filter(|p| is_linux_zoom_exe(&p.exe) && !zoom_pids.contains(&p.parent_pid))
        .map(|p| p.pid)
        .min()
}

/// Parse `wmctrl -lpx` output lines (`<wid> <desktop> <pid> <wm_class> <host> <title...>`) for
/// Zoom windows: the PID is one of `zoom_pids`, or the WM_CLASS is Zoom's (`zoom.Zoom`; needed
/// for Flatpak/Snap Zoom, whose `_NET_WM_PID` is a sandbox PID). Fields are split positionally,
/// so a host name that also appears in the title never truncates it. Pure, for tests.
#[cfg(any(target_os = "linux", test))]
pub fn parse_wmctrl_zoom_windows(output: &str, zoom_pids: &[u32]) -> Vec<WindowInfo> {
    /// Split off the first whitespace-delimited field, returning `(field, rest)`.
    fn next_field(s: &str) -> Option<(&str, &str)> {
        let s = s.trim_start();
        if s.is_empty() {
            return None;
        }
        let end = s.find(char::is_whitespace).unwrap_or(s.len());
        Some((&s[..end], &s[end..]))
    }
    let mut out = Vec::new();
    for line in output.lines() {
        let Some((_wid, rest)) = next_field(line) else { continue };
        let Some((_desktop, rest)) = next_field(rest) else { continue };
        let Some((pid_str, rest)) = next_field(rest) else { continue };
        let Some((wm_class, rest)) = next_field(rest) else { continue };
        let Some((_host, rest)) = next_field(rest) else { continue };
        let pid_match = pid_str.parse::<u32>().is_ok_and(|pid| pid > 0 && zoom_pids.contains(&pid));
        let class_match = wm_class.split('.').any(|part| part.eq_ignore_ascii_case("zoom"));
        if !pid_match && !class_match {
            continue;
        }
        let title = rest.trim();
        out.push(WindowInfo { owner: "zoom".into(), title: (!title.is_empty()).then(|| title.to_string()), sustain_only: false });
    }
    out
}

#[cfg(windows)]
mod win {
    use super::{is_breakout_transition_class, windows_window_title, ProcessEntry, WindowInfo, ZOOM_EXE_WINDOWS};
    use windows_sys::core::BOOL;
    use windows_sys::Win32::Foundation::{CloseHandle, HWND, INVALID_HANDLE_VALUE, LPARAM};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
    };

    fn wide_to_string(buf: &[u16]) -> String {
        let end = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..end])
    }

    pub fn processes() -> Vec<ProcessEntry> {
        let mut out = Vec::new();
        unsafe {
            let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snap == INVALID_HANDLE_VALUE {
                return out;
            }
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            let mut ok = Process32FirstW(snap, &mut entry);
            while ok != 0 {
                out.push(ProcessEntry {
                    pid: entry.th32ProcessID,
                    parent_pid: entry.th32ParentProcessID,
                    exe: wide_to_string(&entry.szExeFile),
                });
                ok = Process32NextW(snap, &mut entry);
            }
            CloseHandle(snap);
        }
        out
    }

    struct Ctx {
        zoom_pids: Vec<u32>,
        windows: Vec<WindowInfo>,
    }

    unsafe extern "system" fn on_window(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam as *mut Ctx);
        let visible = IsWindowVisible(hwnd) != 0;
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if !ctx.zoom_pids.contains(&pid) {
            return 1;
        }
        let mut title = [0u16; 512];
        let n = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32);
        let mut class = [0u16; 256];
        let m = GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32);
        let title = String::from_utf16_lossy(&title[..n.max(0) as usize]);
        let class = String::from_utf16_lossy(&class[..m.max(0) as usize]);
        ctx.windows.push(WindowInfo {
            owner: "zoom".into(),
            title: Some(windows_window_title(&title, &class, visible)),
            sustain_only: !visible || is_breakout_transition_class(&class),
        });
        1
    }

    /// Top-level windows owned by any `Zoom.exe` process.
    pub fn list_zoom_windows() -> Vec<WindowInfo> {
        let zoom_pids: Vec<u32> = processes()
            .into_iter()
            .filter(|p| p.exe.eq_ignore_ascii_case(ZOOM_EXE_WINDOWS))
            .map(|p| p.pid)
            .collect();
        if zoom_pids.is_empty() {
            return Vec::new();
        }
        let mut ctx = Ctx { zoom_pids, windows: Vec::new() };
        unsafe {
            EnumWindows(Some(on_window), &mut ctx as *mut Ctx as LPARAM);
        }
        ctx.windows
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{is_zoom_owner, macos_window_title, WindowInfo};
    use std::ffi::{c_char, c_void};

    type CFTypeRef = *const c_void;
    type CFIndex = isize;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CG_WINDOW_LIST_OPTION_ALL: u32 = 0;
    const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: u32 = 1 << 4;
    const K_CG_NULL_WINDOW_ID: u32 = 0;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative_to_window: u32) -> CFTypeRef;
        fn CGPreflightScreenCaptureAccess() -> bool;
        static kCGWindowOwnerName: CFTypeRef;
        static kCGWindowName: CFTypeRef;
        static kCGWindowLayer: CFTypeRef;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFArrayGetCount(array: CFTypeRef) -> CFIndex;
        fn CFArrayGetValueAtIndex(array: CFTypeRef, idx: CFIndex) -> CFTypeRef;
        fn CFDictionaryGetValue(dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFNumberGetTypeID() -> usize;
        fn CFNumberGetValue(number: CFTypeRef, the_type: CFIndex, value: *mut c_void) -> u8;
        fn CFStringGetTypeID() -> usize;
        fn CFStringGetLength(s: CFTypeRef) -> CFIndex;
        fn CFStringGetMaximumSizeForEncoding(length: CFIndex, encoding: u32) -> CFIndex;
        fn CFStringGetCString(s: CFTypeRef, buffer: *mut c_char, size: CFIndex, encoding: u32) -> u8;
        fn CFRelease(cf: CFTypeRef);
    }

    extern "C" {
        fn lectra_macos_find_zoom_pid() -> u32;
        fn lectra_macos_zoom_meeting_host_running() -> bool;
    }

    pub fn find_zoom_pid() -> Option<u32> {
        let pid = unsafe { lectra_macos_find_zoom_pid() };
        (pid > 0).then_some(pid)
    }

    /// Never prompts; reports whether other apps' window titles are readable.
    pub fn screen_capture_preflight() -> bool {
        // SAFETY: plain C call without arguments (macOS 10.15+; minimum target is 14.2).
        unsafe { CGPreflightScreenCaptureAccess() }
    }

    /// SAFETY: `s` must be null or a valid CF object borrowed for the duration of the call.
    unsafe fn cf_string(s: CFTypeRef) -> Option<String> {
        if s.is_null() || CFGetTypeID(s) != CFStringGetTypeID() {
            return None;
        }
        let len = CFStringGetLength(s);
        let cap = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8).checked_add(1)?;
        if cap <= 0 || cap > 1 << 20 {
            return None;
        }
        let mut buf = vec![0u8; cap as usize];
        if CFStringGetCString(s, buf.as_mut_ptr() as *mut c_char, cap, K_CF_STRING_ENCODING_UTF8) == 0 {
            return None;
        }
        let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        Some(String::from_utf8_lossy(&buf[..end]).into_owned())
    }

    /// SAFETY: `n` must be null or a valid CF object borrowed for the duration of the call.
    unsafe fn cf_i64(n: CFTypeRef) -> Option<i64> {
        const K_CF_NUMBER_SINT64_TYPE: CFIndex = 4;
        if n.is_null() || CFGetTypeID(n) != CFNumberGetTypeID() {
            return None;
        }
        let mut value = 0i64;
        (CFNumberGetValue(n, K_CF_NUMBER_SINT64_TYPE, &mut value as *mut i64 as *mut c_void) != 0).then_some(value)
    }

    pub fn list_windows() -> Vec<WindowInfo> {
        let mut out = Vec::new();
        // SAFETY: plain C call without arguments.
        let meeting_host = unsafe { lectra_macos_zoom_meeting_host_running() };
        // SAFETY: the array returned by a CF "Copy" function is owned by us and released once;
        // dictionary values are borrowed (Get rule) and only read while the array is alive.
        unsafe {
            let array = CGWindowListCopyWindowInfo(
                K_CG_WINDOW_LIST_OPTION_ALL | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS,
                K_CG_NULL_WINDOW_ID,
            );
            if array.is_null() {
                return out;
            }
            let n = CFArrayGetCount(array);
            for i in 0..n {
                let dict = CFArrayGetValueAtIndex(array, i);
                if dict.is_null() {
                    continue;
                }
                let Some(owner) = cf_string(CFDictionaryGetValue(dict, kCGWindowOwnerName)) else {
                    continue;
                };
                let mut title = cf_string(CFDictionaryGetValue(dict, kCGWindowName));
                if is_zoom_owner(&owner) {
                    let layer = cf_i64(CFDictionaryGetValue(dict, kCGWindowLayer)).unwrap_or(0);
                    title = title.map(|t| macos_window_title(t, layer, meeting_host));
                }
                out.push(WindowInfo { owner, title, sustain_only: false });
            }
            CFRelease(array);
        }
        out
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{is_linux_zoom_exe, parse_wmctrl_zoom_windows, ProcessEntry, WindowInfo};
    use crate::model_manager::system_tool;
    use std::fs;
    use std::process::{Command, Stdio};

    /// `pactl` and `parec` (pulseaudio-utils; also used with PipeWire's `pipewire-pulse`) are
    /// installed. A cheap file lookup (no process spawn), since Zoom detection polls this.
    pub fn has_pulse_tools() -> bool {
        let found = |name: &str| {
            let tool = system_tool(name);
            let p = std::path::Path::new(&tool);
            if p.is_absolute() {
                return p.is_file();
            }
            std::env::var_os("PATH")
                .map(|paths| std::env::split_paths(&paths).any(|d| d.join(name).is_file()))
                .unwrap_or(false)
        };
        found("pactl") && found("parec")
    }

    pub fn processes() -> Vec<ProcessEntry> {
        let mut out = Vec::new();
        let Ok(entries) = fs::read_dir("/proc") else { return out };
        for entry in entries.flatten() {
            let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else { continue };
            let stat_path = entry.path().join("stat");
            let Ok(stat) = fs::read_to_string(&stat_path) else { continue };
            let Some(lp) = stat.find('(') else { continue };
            let Some(rp) = stat.rfind(')') else { continue };
            if rp <= lp {
                continue;
            }
            let comm = stat[lp + 1..rp].to_string();
            let rest = &stat[rp + 1..];
            let mut fields = rest.split_whitespace();
            let _state = fields.next();
            let parent_pid = fields.next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
            out.push(ProcessEntry { pid, parent_pid, exe: comm });
        }
        out
    }

    pub fn list_zoom_windows() -> (Vec<WindowInfo>, &'static str, Option<bool>) {
        let procs = processes();
        let zoom_pids: Vec<u32> = procs
            .iter()
            .filter(|p| is_linux_zoom_exe(&p.exe))
            .map(|p| p.pid)
            .collect();
        if zoom_pids.is_empty() {
            return (Vec::new(), "linux_proc", Some(true));
        }
        if let Ok(out) = Command::new(system_tool("wmctrl"))
            .arg("-lpx")
            .stdin(Stdio::null())
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                let wins = parse_wmctrl_zoom_windows(&text, &zoom_pids);
                if !wins.is_empty() {
                    return (wins, "x11_wmctrl", Some(true));
                }
            }
        }
        // Fallback: Zoom is running, but Wayland / missing wmctrl prevents reading titles.
        (vec![WindowInfo { owner: "zoom".into(), title: None, sustain_only: false }], "linux_proc", Some(false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::SessionPolicy;

    fn course(id: &str, name: &str, code: Option<&str>, tags: &[&str]) -> Course {
        Course {
            course_id: id.into(),
            name: name.into(),
            code: code.map(Into::into),
            tags: tags.iter().map(|t| t.to_string()).collect(),
            default_policy: SessionPolicy::default(),
            export_preset_id: None,
            created_at: String::new(),
            updated_at: String::new(),
        }
    }

    fn w(owner: &str, title: Option<&str>) -> WindowInfo {
        WindowInfo { owner: owner.into(), title: title.map(Into::into), sustain_only: false }
    }

    /// Window list of Zoom 7.1.9 on macOS during a meeting, and the same helpers without one.
    #[test]
    fn macos_helper_windows_are_not_meetings() {
        let status = |titles: &[(&str, i64)], host: bool| {
            let windows: Vec<_> = titles
                .iter()
                .map(|(t, layer)| w("Zoom", Some(&macos_window_title(t.to_string(), *layer, host))))
                .collect();
            summarize_zoom_windows(&windows, &[], Some(true), "core_graphics")
        };
        let helpers = [
            ("Zoom Workplace", 0),
            ("Zoomクライアントヘルスチェック", 0),
            ("My Notes", 0),
            ("共有するウィンドウまたはアプリケーションの選択", 3),
            ("ZM_HUD_TOAST_WINDOW", 29),
        ];
        assert!(!status(&helpers, false).in_meeting);
        assert!(!status(&helpers, true).in_meeting);
        assert!(!status(&[("未知の補助ウィンドウ", 0)], false).in_meeting);

        let mut meeting = helpers.to_vec();
        meeting.push(("Zoom ミーティング", 0));
        for host in [false, true] {
            assert_eq!(status(&meeting, host).suggested_title.as_deref(), Some("Zoom ミーティング"));
        }
        assert_eq!(status(&[("線形代数 - Zoom", 0)], true).suggested_title.as_deref(), Some("線形代数"));
        meeting.push(("待機室", 0));
        assert!(!status(&meeting, true).in_meeting);
    }

    #[test]
    fn lobby_and_idle_windows_are_not_meetings() {
        for t in [
            "",
            "   ",
            "Zoom",
            "Zoom Workplace",
            "Settings",
            "設定",
            "Zoom Cloud Meetings",
            "zoom.us",
            "Home",
            "Settings - Zoom",
            "Zoom - Zoom Workplace",
            "Zoom - Free Account",
            "Zoom - Licensed Account",
            "zoom share toolbar window",
            "zoom floating video window",
            "Participants",
            "参加者",
            "Chat",
        ] {
            assert_eq!(classify_zoom_window_title(t), None, "{:?}", t);
        }
    }

    #[test]
    fn meeting_titles_are_cleaned() {
        assert_eq!(classify_zoom_window_title("科学技術社会論 第12回 - Zoom").as_deref(), Some("科学技術社会論 第12回"));
        assert_eq!(classify_zoom_window_title("科学技術社会論 第12回 | Zoom").as_deref(), Some("科学技術社会論 第12回"));
        assert_eq!(classify_zoom_window_title("線形代数 - Zoom Workplace").as_deref(), Some("線形代数"));
        assert_eq!(classify_zoom_window_title("  CS101 Lecture 3 — Zoom  ").as_deref(), Some("CS101 Lecture 3"));
        assert_eq!(classify_zoom_window_title("経済学 - ZOOM").as_deref(), Some("経済学"));
        assert_eq!(classify_zoom_window_title("経済学 - Zoom - Zoom Workplace").as_deref(), Some("経済学"));
        // "Zoom" inside a title is kept.
        assert_eq!(classify_zoom_window_title("Zoomで学ぶ統計 - Zoom").as_deref(), Some("Zoomで学ぶ統計"));
        let generic = classify_zoom_window_title("Zoom Meeting");
        assert_eq!(generic.as_deref(), Some("Zoom Meeting"));
        assert!(is_generic_meeting_title(generic.as_deref().unwrap()));
        assert_eq!(classify_zoom_window_title("Zoom Webinar").as_deref(), Some("Zoom Webinar"));
        assert!(!is_generic_meeting_title("科学技術社会論 第12回"));
    }

    #[test]
    fn course_matching_by_name_code_tags() {
        let courses = vec![
            course("c1", "科学技術社会論", Some("STS101"), &["sts"]),
            course("c2", "線形代数", Some("MATH201"), &["数学"]),
            course("c3", "科学技術社会論演習", None, &[]),
            course("c4", "Intro to Computer Science", Some("CS101"), &["programming"]),
        ];
        assert_eq!(
            match_course_for_title("科学技術社会論 第12回", &courses),
            Some(("c1".into(), "科学技術社会論".into()))
        );
        // Longest name wins.
        assert_eq!(match_course_for_title("科学技術社会論演習 第3回", &courses).unwrap().0, "c3");
        // Code, case-insensitive and full-width tolerant.
        assert_eq!(match_course_for_title("ｍａｔｈ２０１ 第5回", &courses).unwrap().0, "c2");
        assert_eq!(match_course_for_title("cs101 lecture 3", &courses).unwrap().0, "c4");
        // Name with different case/spacing.
        assert_eq!(match_course_for_title("INTRO TO COMPUTERSCIENCE week 2", &courses).unwrap().0, "c4");
        // Tags.
        assert_eq!(match_course_for_title("数学特別講義", &courses).unwrap().0, "c2");
        // No match / generic / empty.
        assert_eq!(match_course_for_title("哲学概論", &courses), None);
        assert_eq!(match_course_for_title("Zoom Meeting", &courses), None);
        assert_eq!(match_course_for_title("", &courses), None);
        assert_eq!(match_course_for_title("科学技術社会論", &[]), None);
        // Single-char keys never match.
        let tiny = vec![course("t", "A", Some("B"), &["C"])];
        assert_eq!(match_course_for_title("A Big Class", &tiny), None);
    }

    #[test]
    fn summarize_zoom_only_open_is_not_a_meeting() {
        let courses = vec![course("c1", "科学技術社会論", None, &[])];
        let s = summarize_zoom_windows(
            &[w("zoom.us", Some("Zoom Workplace")), w("zoom.us", Some("")), w("Finder", Some("科学技術社会論 - Zoom"))],
            &courses,
            Some(true),
            "core_graphics",
        );
        assert!(s.zoom_running);
        assert!(!s.in_meeting);
        assert_eq!(s.suggested_title, None);
        assert_eq!(s.matched_course_id, None);
        assert!(s.note.unwrap().contains("not in a meeting"));

        let none = summarize_zoom_windows(&[w("Safari", Some("Zoom Meeting"))], &courses, Some(true), "core_graphics");
        assert!(!none.zoom_running && !none.in_meeting && none.note.is_none());
    }

    #[test]
    fn summarize_prefers_specific_title_and_matches_course() {
        let courses = vec![course("c1", "科学技術社会論", Some("STS101"), &[])];
        let s = summarize_zoom_windows(
            &[
                w("zoom.us", Some("Zoom Meeting")),
                w("zoom.us", Some("科学技術社会論 第12回 - Zoom")),
                w("zoom.us", Some("Zoom Workplace")),
            ],
            &courses,
            Some(true),
            "core_graphics",
        );
        assert!(s.zoom_running && s.in_meeting);
        assert_eq!(s.raw_window_title.as_deref(), Some("科学技術社会論 第12回 - Zoom"));
        assert_eq!(s.suggested_title.as_deref(), Some("科学技術社会論 第12回"));
        assert_eq!(s.matched_course_id.as_deref(), Some("c1"));
        assert_eq!(s.matched_course_name.as_deref(), Some("科学技術社会論"));
        assert_eq!(s.detection_method, "core_graphics");
        assert!(s.note.is_none());

        let g = summarize_zoom_windows(&[w("zoom.us", Some("Zoom Meeting"))], &courses, Some(true), "core_graphics");
        assert!(g.in_meeting);
        assert_eq!(g.suggested_title.as_deref(), Some("Zoom Meeting"));
        assert_eq!(g.matched_course_id, None);
        assert!(g.note.unwrap().contains("no lecture name"));
    }

    #[test]
    fn summarize_hidden_titles_explains_permission() {
        let s = summarize_zoom_windows(&[w("zoom.us", None), w("zoom.us", None)], &[], Some(false), "core_graphics");
        assert!(s.zoom_running);
        assert!(!s.in_meeting);
        assert!(s.note.unwrap().contains("Screen Recording"));
    }

    #[test]
    fn detect_never_panics() {
        let s = detect_zoom_meeting(&[]);
        assert!(!s.detection_method.is_empty());
        if !s.zoom_running {
            assert!(!s.in_meeting);
        }
    }

    fn p(pid: u32, parent: u32, exe: &str) -> ProcessEntry {
        ProcessEntry { pid, parent_pid: parent, exe: exe.into() }
    }

    #[test]
    fn zoom_root_pid_skips_child_zoom_processes() {
        let procs = [p(4, 0, "System"), p(900, 500, "Zoom.exe"), p(950, 900, "Zoom.exe"), p(960, 900, "CptHost.exe")];
        assert_eq!(pick_zoom_root_pid(&procs), Some(900));
        assert_eq!(pick_zoom_root_pid(&[p(1, 0, "explorer.exe")]), None);
        // two independent roots -> lowest pid, deterministic
        assert_eq!(pick_zoom_root_pid(&[p(30, 1, "zoom.exe"), p(20, 2, "ZOOM.EXE")]), Some(20));
    }

    #[test]
    fn windows_meeting_window_class_counts_as_meeting() {
        assert_eq!(windows_window_title("Zoom Workplace", ZOOM_MEETING_WINDOW_CLASS, true), "Zoom Meeting");
        assert_eq!(windows_window_title("Zoom Workplace", "ZPPTMainFrmWndClassEx", true), "");
        // a recognisable lecture title is kept even on the meeting window
        assert_eq!(windows_window_title("線形代数 第3回", ZOOM_MEETING_WINDOW_CLASS, true), "線形代数 第3回");
        let s = summarize_zoom_windows(
            &[w("zoom", Some(&windows_window_title("Zoom Workplace", ZOOM_MEETING_WINDOW_CLASS, true)))],
            &[],
            Some(true),
            "win32_windows",
        );
        assert!(s.zoom_running && s.in_meeting);
    }

    #[test]
    fn hidden_meeting_window_keeps_the_meeting_until_leaving() {
        // Observed on Zoom Workplace (Windows, 2026-12): minimised to the floating video, then left.
        let status = |windows: &[(&str, &str, bool)]| {
            let windows: Vec<_> = windows
                .iter()
                .map(|(title, class, visible)| WindowInfo {
                    sustain_only: !visible || is_breakout_transition_class(class),
                    ..w("zoom", Some(&windows_window_title(title, class, *visible)))
                })
                .collect();
            summarize_zoom_windows(&windows, &[], Some(true), "win32_windows")
        };
        let minimised = status(&[
            ("Zoom ミーティング", ZOOM_MEETING_TAB_WINDOW_CLASS, false),
            ("Zoom Workplace", "ZPFloatVideoWndClass", true),
            ("ZPToolBarParentWnd", "ZPToolBarParentWndClass", true),
        ]);
        assert!(minimised.in_meeting && minimised.meeting_open && !minimised.can_start);
        let left = status(&[
            ("Zoom Workplace", ZOOM_MEETING_TAB_WINDOW_CLASS, false),
            ("Zoom Workplace", "ZPPTMainFrmWndClassEx", false),
        ]);
        assert!(left.zoom_running && !left.in_meeting);
        // A hidden preview or waiting room left over from joining does not end the meeting.
        let joined = status(&[
            ("video_preview_fit_panel", ZOOM_MEETING_WINDOW_CLASS, false),
            ("Waiting Room", "ZPWaitingRoomWndClass", false),
            ("Zoom ミーティング", ZOOM_MEETING_TAB_WINDOW_CLASS, true),
        ]);
        assert!(joined.in_meeting && joined.can_start);
        // The Join dialog opened during a meeting blocks a new start but does not end the meeting.
        let join_dialog = status(&[
            ("Join Meeting", "ZPPTMainFrmWndClassEx", true),
            ("Zoom ミーティング", ZOOM_MEETING_TAB_WINDOW_CLASS, true),
        ]);
        assert!(join_dialog.meeting_open && !join_dialog.can_start);
        // Between rooms only the transition screen is up.
        let moving = status(&[("", "zWaitingBOAnimationWnd", true)]);
        assert!(moving.meeting_open && !moving.can_start);
        assert!(!status(&[("", "zWaitingBOAnimationWnd", false)]).meeting_open);
    }

    #[test]
    fn current_zoom_meeting_tab_window_counts_as_meeting() {
        // Visible Zoom windows observed in a live meeting on Zoom Workplace (Windows, 2026-12).
        let titles = [
            windows_window_title("ZPToolBarParentWnd", "ZPToolBarParentWndClass", true),
            windows_window_title("Zoom ミーティング", ZOOM_MEETING_TAB_WINDOW_CLASS, true),
            windows_window_title("", "zoom_acc_notify_wnd", true),
            windows_window_title("Zoom Workplace", "ZPPTMainFrmWndClassEx", true),
        ];
        let windows: Vec<_> = titles.iter().map(|t| w("zoom", Some(t))).collect();
        let s = summarize_zoom_windows(&windows, &[], Some(true), "win32_windows");
        assert!(s.zoom_running && s.in_meeting);
        assert_eq!(s.suggested_title.as_deref(), Some("Zoom ミーティング"));
    }

    #[test]
    fn preview_windows_do_not_start_windows_recording_or_fill_the_title() {
        let preview = windows_window_title("video_preview_fit_panel", ZOOM_MEETING_WINDOW_CLASS, true);
        let preview_class = windows_window_title("Zoom", "video_preview_fit_panel", true);
        let helper = windows_window_title("Audio settings", "ZPPTMainFrmWndClassEx", true);
        let meeting = windows_window_title("線形代数 第3回", ZOOM_MEETING_WINDOW_CLASS, true);
        for prejoin in [&preview, &preview_class] {
            let status = summarize_zoom_windows(&[w("zoom", Some(prejoin)), w("zoom", Some(&meeting))], &[], Some(true), "win32_windows");
            assert!(status.zoom_running && !status.in_meeting);
            assert!(status.suggested_title.is_none());
        }
        let status = summarize_zoom_windows(&[w("zoom", Some(&helper)), w("zoom", Some(&meeting))], &[], Some(true), "win32_windows");
        assert_eq!(status.suggested_title.as_deref(), Some("線形代数 第3回"));
    }

    #[test]
    fn linux_zoom_root_pid_and_wmctrl_parsing() {
        let procs = [
            p(1, 0, "systemd"),
            p(4000, 1, "zoom"),
            p(4050, 4000, "zoom"),
            p(4100, 4000, "ZoomWebviewHost"),
        ];
        assert_eq!(pick_linux_zoom_root_pid(&procs), Some(4000));
        let wmctrl = "\
0x04000001  0 1200   gnome-terminal-server.Gnome-terminal  myhost Terminal\n\
0x05000002  0 4000   zoom.Zoom  myhost Zoom Workplace\n\
0x05000003  0 4050   zoom.Zoom  myhost 科学技術社会論 第12回 - Zoom\n";
        let wins = parse_wmctrl_zoom_windows(wmctrl, &[4000, 4050]);
        assert_eq!(wins.len(), 2);
        // Flatpak Zoom: sandbox PID unknown to /proc, matched by WM_CLASS instead.
        assert_eq!(parse_wmctrl_zoom_windows(wmctrl, &[]).len(), 2);
        // A host name repeated in the title does not truncate it; malformed lines are skipped.
        let tricky = "0x1 0 77 zoom.Zoom zoom zoom 演習 第3回\nbroken line\n0x2 0 notapid firefox.Firefox h zoom\n";
        let w = parse_wmctrl_zoom_windows(tricky, &[77]);
        assert_eq!(w.len(), 1);
        assert_eq!(w[0].title.as_deref(), Some("zoom 演習 第3回"));
        assert!(parse_wmctrl_zoom_windows("0x3 0 9 zoom.Zoom host\n", &[9])[0].title.is_none());
        let status = summarize_zoom_windows(&wins, &[], Some(true), "x11_wmctrl");
        assert!(status.zoom_running && status.in_meeting);
        assert_eq!(status.suggested_title.as_deref(), Some("科学技術社会論 第12回"));
    }
}
