//! Zoom online class auto-join helpers:
//! - Converts standard `https://*.zoom.us/j/<id>?pwd=...` links into `zoommtg://` direct-launch
//!   URIs so the browser's "Open Zoom Workplace?" prompt is bypassed when possible.
//! - On Windows, optionally automates Zoom's post-launch confirmation dialogs (pre-join video/mic
//!   preview and "Join with Computer Audio") using Windows UI Automation, scoped strictly to
//!   `Zoom.exe` windows and bounded by a short timeout.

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

/// Open an online class URL and (for Zoom on Windows when enabled) watch for the pre-join preview
/// and computer-audio dialogs to apply the user's mic/video preferences and click Join.
pub fn join_online_class(url: &str, prefs: ZoomJoinPrefs) -> Result<(), String> {
    let clean = sanitize_online_url(Some(url))
        .ok_or_else(|| "有効なオンライン授業 URL（https:// / http:// / zoommtg://）ではありません".to_string())?;
    let zoom = is_zoom_url(&clean);

    // Prefer direct zoommtg:// launch for Zoom links to skip the browser prompt; fall back to HTTPS.
    if let Some(direct) = to_zoom_direct_url(&clean) {
        if open_online_url(&direct).is_err() {
            open_online_url(&clean)?;
        }
    } else {
        open_online_url(&clean)?;
    }

    if zoom && prefs.auto_confirm {
        spawn_confirm_watcher(prefs);
    }
    Ok(())
}

#[cfg(windows)]
fn spawn_confirm_watcher(prefs: ZoomJoinPrefs) {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicBool, Ordering};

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
        .name("lectra-zoom-confirm".into())
        .spawn(move || {
            let status = Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-NonInteractive",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-STA",
                    "-Command",
                    ZOOM_CONFIRM_PS1,
                ])
                .env("LECTRA_ZOOM_MIC", mic_arg)
                .env("LECTRA_ZOOM_VIDEO", video_arg)
                .env("LECTRA_ZOOM_TIMEOUT_SEC", "45")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
                .status();
            let _ = status;
            WATCHER_RUNNING.store(false, Ordering::SeqCst);
        });
}

#[cfg(not(windows))]
fn spawn_confirm_watcher(_prefs: ZoomJoinPrefs) {
    // UI Automation dialog auto-confirmation is currently implemented on Windows only.
}

/// Windows UI Automation watcher scoped strictly to `Zoom.exe` windows.
/// Reads preferences exclusively from environment variables (`LECTRA_ZOOM_MIC`, `LECTRA_ZOOM_VIDEO`,
/// `LECTRA_ZOOM_TIMEOUT_SEC`) so no untrusted input is ever interpolated into PowerShell code.
#[cfg(windows)]
const ZOOM_CONFIRM_PS1: &str = r#"
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$micPref = $env:LECTRA_ZOOM_MIC
$videoPref = $env:LECTRA_ZOOM_VIDEO
$timeoutSec = 45
[void][int]::TryParse($env:LECTRA_ZOOM_TIMEOUT_SEC, [ref]$timeoutSec)
if ($timeoutSec -lt 5 -or $timeoutSec -gt 90) { $timeoutSec = 45 }

$root = [System.Windows.Automation.AutomationElement]::RootElement
$btnCond = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Button
)

function Invoke-El($el) {
    if ($null -eq $el) { return $false }
    try {
        $p = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) {
            $p.Invoke()
            return $true
        }
        $tp = $null
        if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
            $tp.Toggle()
            return $true
        }
    } catch {}
    return $false
}

function Match-Any($text, [string[]]$patterns) {
    if ([string]::IsNullOrWhiteSpace($text)) { return $false }
    $t = $text.Trim().ToLowerInvariant()
    foreach ($pat in $patterns) {
        if ($t -eq $pat -or $t.Contains($pat)) { return $true }
    }
    return $false
}

function Match-Exact($text, [string[]]$patterns) {
    if ([string]::IsNullOrWhiteSpace($text)) { return $false }
    $t = $text.Trim().ToLowerInvariant()
    foreach ($pat in $patterns) {
        if ($t -eq $pat) { return $true }
    }
    return $false
}

$deadline = (Get-Date).AddSeconds($timeoutSec)
$previewAdjusted = $false
$previewJoined = $false
$audioJoined = $false
$meetingMicChecked = $false
$meetingSeenAt = $null

while ((Get-Date) -lt $deadline) {
    $procs = Get-Process -Name Zoom -ErrorAction SilentlyContinue
    if (-not $procs) {
        Start-Sleep -Milliseconds 500
        continue
    }
    $pids = @($procs | ForEach-Object { $_.Id })

    $condList = New-Object 'System.Collections.Generic.List[System.Windows.Automation.Condition]'
    foreach ($pidVal in $pids) {
        $condList.Add((New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
            [int]$pidVal
        )))
    }
    $winCond = if ($condList.Count -eq 1) {
        $condList[0]
    } else {
        New-Object System.Windows.Automation.OrCondition($condList.ToArray())
    }

    $windows = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $winCond)
    $hasPreview = $false
    $hasAudioDialog = $false
    $inMeetingWin = $null

    foreach ($w in $windows) {
        $wName = ''
        $wClass = ''
        try {
            $wName = $w.Current.Name
            $wClass = $w.Current.ClassName
        } catch { continue }

        if ($wClass -eq 'ZPContentViewWndClass' -or $wClass -eq 'ConfMultiTabContentWndClass') {
            $inMeetingWin = $w
        }

        $buttons = $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
        if ($null -eq $buttons -or $buttons.Count -eq 0) { continue }

        # 1) Legacy video preview dialog ("Join with Video" / "Join without Video")
        $joinWithVideoBtn = $null
        $joinWithoutVideoBtn = $null
        # 2) Computer audio confirmation dialog ("Join with Computer Audio")
        $joinAudioBtn = $null
        # 3) Unified pre-join preview ("Join" + mic/video toggles)
        $genericJoinBtn = $null
        $micMuteBtn = $null
        $micUnmuteBtn = $null
        $videoStopBtn = $null
        $videoStartBtn = $null

        foreach ($b in $buttons) {
            $bName = ''
            try { $bName = $b.Current.Name } catch { continue }
            if ([string]::IsNullOrWhiteSpace($bName)) { continue }

            if (Match-Any $bName @('join without video', 'ビデオなしで参加', 'ビデオをオフにして参加')) {
                $joinWithoutVideoBtn = $b
            } elseif (Match-Any $bName @('join with video', 'ビデオ付きで参加', 'ビデオをオンにして参加')) {
                $joinWithVideoBtn = $b
            } elseif (Match-Any $bName @('join with computer audio', 'コンピューターオーディオに参加', 'コンピューター オーディオに参加', 'コンピュータオーディオに参加', 'コンピューターでオーディオに参加', 'コンピュータでオーディオに参加')) {
                $joinAudioBtn = $b
            } elseif (Match-Exact $bName @('join', '参加', 'ミーティングに参加', 'join meeting')) {
                $genericJoinBtn = $b
            } elseif (Match-Any $bName @('unmute', 'ミュート解除', 'ミュートを解除', 'オーディオをオン')) {
                $micUnmuteBtn = $b
            } elseif (Match-Any $bName @('mute', 'ミュート', 'オーディオをオフ')) {
                $micMuteBtn = $b
            } elseif (Match-Any $bName @('start video', 'ビデオの開始', 'ビデオを開始', 'カメラをオン')) {
                $videoStartBtn = $b
            } elseif (Match-Any $bName @('stop video', 'ビデオの停止', 'ビデオを停止', 'カメラをオフ')) {
                $videoStopBtn = $b
            }
        }

        # Case A: Legacy video preview dialog
        if ($null -ne $joinWithoutVideoBtn -or $null -ne $joinWithVideoBtn) {
            $hasPreview = $true
            if (-not $previewJoined) {
                $target = if ($videoPref -eq 'on' -and $null -ne $joinWithVideoBtn) { $joinWithVideoBtn } elseif ($null -ne $joinWithoutVideoBtn) { $joinWithoutVideoBtn } else { $joinWithVideoBtn }
                if (Invoke-El $target) {
                    $previewJoined = $true
                    Start-Sleep -Milliseconds 600
                }
            }
            continue
        }

        # Case B: Audio join dialog
        if ($null -ne $joinAudioBtn) {
            $hasAudioDialog = $true
            if (-not $audioJoined) {
                if (Invoke-El $joinAudioBtn) {
                    $audioJoined = $true
                    Start-Sleep -Milliseconds 600
                }
            }
            continue
        }

        # Case C: Unified Zoom Workplace pre-join preview window
        $isPrejoinWindow = ($wClass -like 'video_preview*') -or (Match-Any $wName @('video preview', 'ビデオプレビュー', 'ビデオ プレビュー', 'video_preview')) -or (($null -ne $genericJoinBtn) -and (($null -ne $micMuteBtn -or $null -ne $micUnmuteBtn) -or ($null -ne $videoStopBtn -or $null -ne $videoStartBtn)))
        if ($isPrejoinWindow -and $w -ne $inMeetingWin) {
            $hasPreview = $true
            if (-not $previewAdjusted) {
                if ($micPref -eq 'mute' -and $null -ne $micMuteBtn -and $null -eq $micUnmuteBtn) {
                    [void](Invoke-El $micMuteBtn)
                    Start-Sleep -Milliseconds 200
                } elseif ($micPref -eq 'unmute' -and $null -ne $micUnmuteBtn -and $null -eq $micMuteBtn) {
                    [void](Invoke-El $micUnmuteBtn)
                    Start-Sleep -Milliseconds 200
                }
                if ($videoPref -eq 'off' -and $null -ne $videoStopBtn -and $null -eq $videoStartBtn) {
                    [void](Invoke-El $videoStopBtn)
                    Start-Sleep -Milliseconds 200
                } elseif ($videoPref -eq 'on' -and $null -ne $videoStartBtn -and $null -eq $videoStopBtn) {
                    [void](Invoke-El $videoStartBtn)
                    Start-Sleep -Milliseconds 200
                }
                $previewAdjusted = $true
            }
            if (-not $previewJoined -and $null -ne $genericJoinBtn) {
                if (Invoke-El $genericJoinBtn) {
                    $previewJoined = $true
                    Start-Sleep -Milliseconds 600
                }
            }
        }
    }

    # Once inside the active meeting window with no preview/audio dialog open, verify mic state once
    # (legacy video preview only picks video, not mic) and exit after a short settle window.
    if ($null -ne $inMeetingWin -and -not $hasPreview -and -not $hasAudioDialog) {
        if ($null -eq $meetingSeenAt) {
            $meetingSeenAt = Get-Date
        }
        if (-not $meetingMicChecked -and ((Get-Date) - $meetingSeenAt).TotalSeconds -ge 2.0) {
            $meetingMicChecked = $true
            $mButtons = $inMeetingWin.FindAll([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
            $mMute = $null
            $mUnmute = $null
            foreach ($b in $mButtons) {
                $bn = ''
                try { $bn = $b.Current.Name } catch { continue }
                if (Match-Any $bn @('unmute', 'ミュート解除', 'ミュートを解除')) {
                    $mUnmute = $b
                } elseif (Match-Any $bn @('mute', 'ミュート')) {
                    $mMute = $b
                }
            }
            if ($micPref -eq 'mute' -and $null -ne $mMute -and $null -eq $mUnmute) {
                [void](Invoke-El $mMute)
            } elseif ($micPref -eq 'unmute' -and $null -ne $mUnmute -and $null -eq $mMute) {
                [void](Invoke-El $mUnmute)
            }
        }
        if (((Get-Date) - $meetingSeenAt).TotalSeconds -ge 5.0) {
            break
        }
    }

    Start-Sleep -Milliseconds 500
}
"#;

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
}
