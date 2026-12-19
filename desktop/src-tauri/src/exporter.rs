use crate::models::{Segment, SessionMetadata, Summary, TranscriptRevision};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportOptions {
    pub format: String,
    pub include_transcript: bool,
    pub include_summary: bool,
    pub include_metadata: bool,
    pub timestamp_style: String,
    pub include_speaker: bool,
    pub use_edited_if_available: bool,
    /// Drop Japanese/English fillers (えーと, えっと, えー, あのー, あー, うーん, um, uh).
    #[serde(default)]
    pub remove_fillers: bool,
    /// Collapse immediately repeated words/phrases (言い直し・繰り返し).
    #[serde(default)]
    pub remove_repetitions: bool,
    /// `{date}` / `{title}` template for `suggested_filename` (extension is appended).
    #[serde(default)]
    pub filename_template: Option<String>,
}

impl Default for ExportOptions {
    fn default() -> Self {
        Self {
            format: "md".into(),
            include_transcript: true,
            include_summary: true,
            include_metadata: true,
            timestamp_style: "start".into(),
            include_speaker: false,
            use_edited_if_available: true,
            remove_fillers: false,
            remove_repetitions: false,
            filename_template: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportPreview {
    pub format: String,
    pub content: String,
    pub warnings: Vec<String>,
    /// Filesystem-safe default file name (same one `write_export_file` uses without a dest).
    #[serde(default)]
    pub suggested_filename: String,
}

fn format_hms(ms: i64, sep: char) -> String {
    let clamped = ms.max(0);
    let h = clamped / 3_600_000;
    let m = (clamped % 3_600_000) / 60_000;
    let s = (clamped % 60_000) / 1000;
    let rem = clamped % 1000;
    format!("{:02}:{:02}:{:02}{}{:03}", h, m, s, sep, rem)
}

fn format_short(ms: i64) -> String {
    let clamped = ms.max(0);
    let h = clamped / 3_600_000;
    let m = (clamped % 3_600_000) / 60_000;
    let s = (clamped % 60_000) / 1000;
    if h > 0 {
        format!("{:02}:{:02}:{:02}", h, m, s)
    } else {
        format!("{:02}:{:02}", m, s)
    }
}

fn raw_seg_text(seg: &Segment, use_edited: bool) -> &str {
    if use_edited {
        seg.edited.as_deref().unwrap_or(&seg.verbatim)
    } else {
        &seg.verbatim
    }
}

fn seg_text(seg: &Segment, opts: &ExportOptions) -> String {
    let mut text = raw_seg_text(seg, opts.use_edited_if_available).to_string();
    if opts.remove_fillers {
        text = strip_fillers(&text);
    }
    if opts.remove_repetitions {
        text = collapse_repetitions(&text);
    }
    text
}

fn is_filler_boundary(c: char) -> bool {
    c.is_whitespace() || matches!(c, '、' | '。')
}

/// Length (in chars) of a filler starting at `chars[i]`, if any. Mirrors the UI preview:
/// `(^|[\s、。])(えーと|えっと|えー+|あのー+|あー+|うーん)[、,\s]*` plus English um/uh/erm.
fn filler_len(chars: &[char], i: usize) -> Option<usize> {
    let at = |k: usize| chars.get(i + k).copied();
    let starts = |lit: &str| lit.chars().enumerate().all(|(k, c)| at(k) == Some(c));
    let long_vowel_run = |from: usize| {
        let mut n = 0;
        while at(from + n) == Some('ー') {
            n += 1;
        }
        n
    };
    let jp = if starts("えーと") || starts("えっと") || starts("うーん") {
        Some(3)
    } else if starts("あの") && long_vowel_run(2) > 0 {
        Some(2 + long_vowel_run(2))
    } else if (starts("え") || starts("あ")) && long_vowel_run(1) > 0 {
        Some(1 + long_vowel_run(1))
    } else {
        None
    };
    if jp.is_some() {
        return jp;
    }
    for word in ["uhm", "erm", "um", "uh"] {
        let n = word.chars().count();
        let matches = word
            .chars()
            .enumerate()
            .all(|(k, c)| at(k).map(|x| x.to_ascii_lowercase()) == Some(c));
        let ends_word = at(n).map(|c| !c.is_alphanumeric()).unwrap_or(true);
        if matches && ends_word {
            return Some(n);
        }
    }
    None
}

/// Remove fillers at word/phrase boundaries (never inside words).
pub fn strip_fillers(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        let at_boundary = i == 0 || is_filler_boundary(chars[i - 1]);
        if at_boundary {
            if let Some(n) = filler_len(&chars, i) {
                i += n;
                while i < chars.len() && (chars[i] == '、' || chars[i] == ',' || chars[i].is_whitespace()) {
                    i += 1;
                }
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    collapse_spaces(&out)
}

fn collapse_spaces(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_space = false;
    for c in s.chars() {
        if c.is_whitespace() {
            if !prev_space {
                out.push(' ');
            }
            prev_space = true;
        } else {
            out.push(c);
            prev_space = false;
        }
    }
    out.trim().to_string()
}

fn is_word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '\''
}

/// Collapse an immediately repeated word/phrase (`これは、これは重要` → `これは重要`,
/// `the the` → `the`). Without a separator only phrases of >= 3 chars are collapsed so that
/// reduplicated words such as `いろいろ` / `まだまだ` are kept.
pub fn collapse_repetitions(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out: Vec<char> = Vec::with_capacity(chars.len());
    let mut i = 0;
    'outer: while i < chars.len() {
        let max_len = ((chars.len() - i) / 2).min(16);
        for len in (2..=max_len).rev() {
            let first = &chars[i..i + len];
            if first.iter().all(|c| c.is_whitespace() || matches!(c, '、' | ',' | '。')) {
                continue;
            }
            let mut j = i + len;
            let mut sep = 0;
            while j < chars.len() && sep < 2 && (chars[j] == '、' || chars[j] == ',' || chars[j].is_whitespace()) {
                j += 1;
                sep += 1;
            }
            if sep == 0 && len < 3 {
                continue;
            }
            if j + len > chars.len() || chars[j..j + len] != *first {
                continue;
            }
            // ASCII words must repeat as whole words.
            if is_word_char(first[0]) {
                let before_ok = i == 0 || !is_word_char(chars[i - 1]);
                let after_ok = chars.get(j + len).map(|c| !is_word_char(*c)).unwrap_or(true);
                if !(before_ok && after_ok && sep > 0) {
                    continue;
                }
            }
            // Skip the first copy and its separator; the second copy is processed normally
            // (so triple repetitions collapse too).
            i = j;
            continue 'outer;
        }
        out.push(chars[i]);
        i += 1;
    }
    collapse_spaces(&out.into_iter().collect::<String>())
}

/// RFC 4180 field quoting + spreadsheet formula-injection guard.
fn csv_field(value: &str) -> String {
    let guarded = match value.chars().next() {
        Some('=' | '+' | '-' | '@' | '\t' | '\r') => format!("'{}", value),
        _ => value.to_string(),
    };
    format!("\"{}\"", guarded.replace('"', "\"\""))
}

fn speaker_name(seg: &Segment) -> &str {
    if let Some(ref s) = seg.speaker_id {
        s.as_str()
    } else if seg.speaker_kind == "self" {
        "Me"
    } else if seg.speaker_kind == "inferred" {
        "Speaker (inferred)"
    } else {
        "Unknown"
    }
}

/// Shared renderer for both live preview and actual file export (SPEC-01 §8).
pub fn render_export(
    session: &SessionMetadata,
    revision: Option<&TranscriptRevision>,
    summaries: &[Summary],
    opts: &ExportOptions,
) -> ExportPreview {
    let mut warnings = Vec::new();
    let segments = revision.map(|r| r.segments.as_slice()).unwrap_or(&[]);

    if matches!(opts.format.as_str(), "srt" | "vtt") && opts.timestamp_style == "none" {
        warnings.push(format!(
            "{} requires timestamps; 'none' option was overridden.",
            opts.format.to_uppercase()
        ));
    }

    let content = match opts.format.as_str() {
        "srt" => segments
            .iter()
            .enumerate()
            .map(|(idx, seg)| {
                let text = seg_text(seg, opts);
                let line = if opts.include_speaker {
                    format!("{}: {}", speaker_name(seg), text)
                } else {
                    text
                };
                format!(
                    "{}\n{} --> {}\n{}",
                    idx + 1,
                    format_hms(seg.start_ms, ','),
                    format_hms(seg.end_ms, ','),
                    line
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n"),
        "vtt" => {
            let mut out = vec!["WEBVTT".to_string()];
            for seg in segments {
                let text = seg_text(seg, opts);
                let line = if opts.include_speaker {
                    format!("{}: {}", speaker_name(seg), text)
                } else {
                    text
                };
                out.push(format!(
                    "{} --> {}\n{}",
                    format_hms(seg.start_ms, '.'),
                    format_hms(seg.end_ms, '.'),
                    line
                ));
            }
            out.join("\n\n")
        }
        "csv" => {
            let mut rows = vec!["segment_id,start_ms,end_ms,start,end,speaker,text".to_string()];
            if opts.include_transcript {
                for seg in segments {
                    rows.push(format!(
                        "{},{},{},{},{},{},{}",
                        csv_field(&seg.segment_id),
                        seg.start_ms,
                        seg.end_ms,
                        csv_field(&format_hms(seg.start_ms, '.')),
                        csv_field(&format_hms(seg.end_ms, '.')),
                        csv_field(if opts.include_speaker { speaker_name(seg) } else { "" }),
                        csv_field(&seg_text(seg, opts)),
                    ));
                }
            }
            // CRLF per RFC 4180 + UTF-8 BOM so Excel opens Japanese text correctly.
            format!("\u{feff}{}\r\n", rows.join("\r\n"))
        }
        "json" => serde_json::to_string_pretty(&serde_json::json!({
            "schema_version": session.schema_version,
            "session": if opts.include_metadata { serde_json::to_value(session).ok() } else { None },
            "transcript": if opts.include_transcript { serde_json::to_value(revision).ok() } else { None },
            "summaries": if opts.include_summary { serde_json::to_value(summaries).ok() } else { None },
        }))
        .unwrap_or_else(|_| "{}".to_string()),
        "txt" => {
            let mut lines = Vec::new();
            if opts.include_metadata {
                lines.push(format!("Title: {}", session.title));
                lines.push(format!("Started: {}", session.started_at));
                lines.push(String::new());
            }
            if opts.include_summary && !summaries.is_empty() {
                lines.push("=== Summary ===".to_string());
                for s in summaries {
                    lines.push(s.markdown.clone());
                }
                lines.push(String::new());
            }
            if opts.include_transcript {
                lines.push("=== Transcript ===".to_string());
                for seg in segments {
                    let ts = match opts.timestamp_style.as_str() {
                        "start" => format!("[{}] ", format_short(seg.start_ms)),
                        "start_end" | "word" => format!(
                            "[{} - {}] ",
                            format_short(seg.start_ms),
                            format_short(seg.end_ms)
                        ),
                        _ => String::new(),
                    };
                    let spk = if opts.include_speaker {
                        format!("{}: ", speaker_name(seg))
                    } else {
                        String::new()
                    };
                    lines.push(format!("{}{}{}", ts, spk, seg_text(seg, opts)));
                }
            }
            lines.join("\n")
        }
        _ => {
            // Markdown default
            let mut lines = Vec::new();
            if opts.include_metadata {
                lines.push(format!("# {}", session.title));
                lines.push(String::new());
                lines.push(format!("- **Date**: {}", session.started_at));
                lines.push(format!("- **Duration**: {}", format_short(session.duration_ms)));
                lines.push(String::new());
            }
            if opts.include_summary && !summaries.is_empty() {
                lines.push("## Summary".to_string());
                lines.push(String::new());
                for s in summaries {
                    lines.push(s.markdown.clone());
                    lines.push(String::new());
                }
            }
            if opts.include_transcript {
                lines.push("## Transcript".to_string());
                lines.push(String::new());
                for seg in segments {
                    let ts = match opts.timestamp_style.as_str() {
                        "start" => format!("[{}] ", format_short(seg.start_ms)),
                        "start_end" | "word" => format!(
                            "[{} - {}] ",
                            format_short(seg.start_ms),
                            format_short(seg.end_ms)
                        ),
                        _ => String::new(),
                    };
                    let spk = if opts.include_speaker {
                        format!("**{}**: ", speaker_name(seg))
                    } else {
                        String::new()
                    };
                    lines.push(format!(
                        "- {}{}{}",
                        ts,
                        spk,
                        seg_text(seg, opts)
                    ));
                }
            }
            lines.join("\n")
        }
    };

    if opts.format == "json" && (opts.remove_fillers || opts.remove_repetitions) {
        warnings.push("JSON export keeps the stored transcript unmodified; filler/repetition removal is not applied.".to_string());
    }

    ExportPreview {
        format: opts.format.clone(),
        content,
        warnings,
        suggested_filename: suggested_export_filename(session, opts),
    }
}

#[derive(Debug, Error)]
pub enum ExportWriteError {
    #[error("Export target already exists (overwrite requires explicit confirmation): {0}")]
    AlreadyExists(PathBuf),
    #[error("Refusing to write export inside the protected Lectra data directory (only exports/ is allowed): {0}")]
    ProtectedPath(PathBuf),
    #[error("Export IO error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportWriteResult {
    pub path: String,
    pub format: String,
    pub bytes: u64,
    /// Same as `bytes` (name used by the desktop UI).
    pub bytes_written: u64,
    pub sha256: String,
    pub overwritten: bool,
    pub warnings: Vec<String>,
}

pub fn file_extension(format: &str) -> &'static str {
    match format {
        "txt" => "txt",
        "csv" => "csv",
        "json" => "json",
        "srt" => "srt",
        "vtt" => "vtt",
        _ => "md",
    }
}

fn sanitize_file_component(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .trim_matches('.')
        .to_string()
}

/// Sanitize a user/UI supplied file name into a single safe path component.
pub fn sanitize_file_name(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let cleaned: String = sanitize_file_component(&base).chars().take(160).collect();
    if cleaned.is_empty() {
        "export.md".into()
    } else {
        cleaned
    }
}

/// `filename_template` (`{date}`, `{title}`) based name, falling back to
/// `default_export_filename`. Always a single sanitized path component.
pub fn suggested_export_filename(session: &SessionMetadata, opts: &ExportOptions) -> String {
    let Some(template) = opts.filename_template.as_deref().filter(|t| !t.trim().is_empty()) else {
        return default_export_filename(session, &opts.format);
    };
    let date: String = session.started_at.chars().take(10).collect();
    let expanded = template.replace("{date}", &date).replace("{title}", &session.title);
    let mut base: String = sanitize_file_component(&expanded).chars().take(120).collect();
    if base.is_empty() {
        base = "session".into();
    }
    format!("{}.{}", base, file_extension(&opts.format))
}

/// Build a filesystem-safe default file name: `<YYYY-MM-DD>_<title>.<ext>`.
pub fn default_export_filename(session: &SessionMetadata, format: &str) -> String {
    let date: String = session.started_at.chars().take(10).collect();
    let mut title: String = session
        .title
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect::<String>()
        .trim()
        .trim_matches('.')
        .to_string();
    if title.is_empty() {
        title = "session".into();
    }
    let title: String = title.chars().take(80).collect();
    format!("{}_{}.{}", date, title, file_extension(format))
}

fn normalize_dir(p: &Path) -> PathBuf {
    fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

/// Where exports may NOT go: everything under `protected_root` except `allowed_subdir`
/// (M4: the whole app data dir is protected, only `<data_dir>/exports/` is writable).
#[derive(Debug, Clone, Copy)]
pub struct ExportGuard<'a> {
    pub protected_root: &'a Path,
    pub allowed_subdir: Option<&'a Path>,
}

/// Resolve `dir` to an absolute, symlink-free path even if it does not exist yet: the nearest
/// existing ancestor is canonicalized and the missing tail is appended. `..` is rejected.
fn resolve_for_check(dir: &Path) -> Result<PathBuf, ExportWriteError> {
    use std::path::Component;
    if dir.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(ExportWriteError::ProtectedPath(dir.to_path_buf()));
    }
    let abs = if dir.is_absolute() { dir.to_path_buf() } else { std::env::current_dir()?.join(dir) };
    let mut existing = abs.as_path();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(c) = fs::canonicalize(existing) {
            let mut out = c;
            for t in tail.iter().rev() {
                out.push(t);
            }
            return Ok(out);
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                tail.push(name.to_os_string());
                existing = parent;
            }
            _ => return Ok(abs),
        }
    }
}

fn check_guard(dir: &Path, guard: Option<&ExportGuard<'_>>) -> Result<PathBuf, ExportWriteError> {
    let resolved = resolve_for_check(dir)?;
    if let Some(g) = guard {
        let root = resolve_for_check(g.protected_root)?;
        if resolved.starts_with(&root) {
            let allowed = match g.allowed_subdir {
                Some(sub) => resolved.starts_with(resolve_for_check(sub)?),
                None => false,
            };
            if !allowed {
                return Err(ExportWriteError::ProtectedPath(dir.to_path_buf()));
            }
        }
    }
    Ok(resolved)
}

/// Write an already-rendered export (the SAME `ExportPreview` that the UI previewed) to disk.
///
/// - Refuses to overwrite an existing file unless `allow_overwrite` is true (no silent overwrite).
/// - Refuses to write inside `guard.protected_root` (the app data dir: recordings, database,
///   models, settings) except under `guard.allowed_subdir` (`exports/`). The check runs BEFORE
///   any directory is created and again on the created directory (symlink races).
/// - Writes to a temp file first, then publishes it atomically.
pub fn write_export(
    preview: &ExportPreview,
    dest: &Path,
    allow_overwrite: bool,
    guard: Option<&ExportGuard<'_>>,
) -> Result<ExportWriteResult, ExportWriteError> {
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    check_guard(&parent, guard)?;
    fs::create_dir_all(&parent)?;
    let parent_norm = normalize_dir(&parent);
    check_guard(&parent_norm, guard)?;
    let file_name = dest
        .file_name()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "missing file name"))?;
    let final_path = parent_norm.join(file_name);
    let existed = final_path.exists();
    if existed && !allow_overwrite {
        return Err(ExportWriteError::AlreadyExists(final_path));
    }

    let bytes = preview.content.as_bytes();
    let tmp = parent_norm.join(format!(
        ".{}.{}.lectra-tmp",
        file_name.to_string_lossy(),
        uuid::Uuid::new_v4()
    ));
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }

    let publish = if allow_overwrite {
        fs::rename(&tmp, &final_path)
    } else {
        // hard_link fails if the target appeared meanwhile -> atomic no-clobber publish.
        match fs::hard_link(&tmp, &final_path) {
            Ok(()) => fs::remove_file(&tmp),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let _ = fs::remove_file(&tmp);
                return Err(ExportWriteError::AlreadyExists(final_path));
            }
            Err(_) => {
                if final_path.exists() {
                    let _ = fs::remove_file(&tmp);
                    return Err(ExportWriteError::AlreadyExists(final_path));
                }
                fs::rename(&tmp, &final_path)
            }
        }
    };
    if let Err(e) = publish {
        let _ = fs::remove_file(&tmp);
        return Err(e.into());
    }

    let mut hasher = Sha256::new();
    hasher.update(bytes);
    Ok(ExportWriteResult {
        path: final_path.to_string_lossy().into_owned(),
        format: preview.format.clone(),
        bytes: bytes.len() as u64,
        bytes_written: bytes.len() as u64,
        sha256: hex::encode(hasher.finalize()),
        overwritten: existed,
        warnings: preview.warnings.clone(),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportPreviewChunk {
    pub format: String,
    pub content: String,
    pub warnings: Vec<String>,
    pub suggested_filename: String,
    pub offset_lines: usize,
    pub returned_lines: usize,
    pub total_lines: usize,
    pub total_bytes: usize,
    pub has_more: bool,
}
