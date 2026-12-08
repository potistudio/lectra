//! Zoom meeting detection from window titles, plus course auto-matching.
//!
//! Detection is read-only and passive: it enumerates on-screen window metadata with CoreGraphics
//! `CGWindowListCopyWindowInfo` (no Automation/AppleScript prompt, no subprocess). Window
//! *titles* of other apps are only visible with Screen Recording permission; without it Zoom is
//! still detected as running (owner name is always visible) and a `note` explains why the
//! meeting title is unknown. Zoom merely being open (home/lobby/settings windows) never counts as
//! being in a meeting, so it can never trigger recording on its own.

use crate::models::Course;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ZoomWindowStatus {
    pub zoom_running: bool,
    pub in_meeting: bool,
    pub raw_window_title: Option<String>,
    pub suggested_title: Option<String>,
    pub matched_course_id: Option<String>,
    pub matched_course_name: Option<String>,
    /// `"core_graphics"` on macOS, `"unsupported"` elsewhere.
    pub detection_method: String,
    pub note: Option<String>,
}

/// One window as reported by the OS: owning process name and (possibly hidden) title.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowInfo {
    pub owner: String,
    pub title: Option<String>,
}

/// Process / owner names used by the Zoom desktop client on macOS.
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

/// Classify a Zoom window title. Returns the cleaned meeting/lecture title when the window
/// belongs to an active meeting, and `None` for lobby/idle/settings/helper windows (so Zoom
/// merely running never triggers meeting detection).
pub fn classify_zoom_window_title(raw: &str) -> Option<String> {
    let cleaned = strip_zoom_suffixes(raw);
    let lower = cleaned.to_lowercase();
    if lower.is_empty() || NON_MEETING_TITLES.contains(&lower.as_str()) || is_internal_window(&lower) {
        return None;
    }
    Some(cleaned)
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
    let chosen = meetings
        .iter()
        .find(|(_, clean)| !is_generic_meeting_title(clean))
        .or_else(|| meetings.first());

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
        raw_window_title: chosen.map(|(raw, _)| (*raw).to_string()),
        suggested_title: chosen.map(|(_, clean)| clean.clone()),
        matched_course_id: matched.as_ref().map(|m| m.0.clone()),
        matched_course_name: matched.map(|m| m.1),
        detection_method: detection_method.into(),
        note,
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
    #[cfg(not(target_os = "macos"))]
    {
        let mut s = summarize_zoom_windows(&[], courses, None, "unsupported");
        s.note = Some("Zoom window detection is only available on macOS. / Zoom の検出は macOS のみ対応です。".into());
        s
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::WindowInfo;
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
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFArrayGetCount(array: CFTypeRef) -> CFIndex;
        fn CFArrayGetValueAtIndex(array: CFTypeRef, idx: CFIndex) -> CFTypeRef;
        fn CFDictionaryGetValue(dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFGetTypeID(cf: CFTypeRef) -> usize;
        fn CFStringGetTypeID() -> usize;
        fn CFStringGetLength(s: CFTypeRef) -> CFIndex;
        fn CFStringGetMaximumSizeForEncoding(length: CFIndex, encoding: u32) -> CFIndex;
        fn CFStringGetCString(s: CFTypeRef, buffer: *mut c_char, size: CFIndex, encoding: u32) -> u8;
        fn CFRelease(cf: CFTypeRef);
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

    pub fn list_windows() -> Vec<WindowInfo> {
        let mut out = Vec::new();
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
                let title = cf_string(CFDictionaryGetValue(dict, kCGWindowName));
                out.push(WindowInfo { owner, title });
            }
            CFRelease(array);
        }
        out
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
        WindowInfo { owner: owner.into(), title: title.map(Into::into) }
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
}
