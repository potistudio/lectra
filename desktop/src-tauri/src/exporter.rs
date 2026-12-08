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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportPreview {
    pub format: String,
    pub content: String,
    pub warnings: Vec<String>,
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

fn seg_text<'a>(seg: &'a Segment, use_edited: bool) -> &'a str {
    if use_edited {
        seg.edited.as_deref().unwrap_or(&seg.verbatim)
    } else {
        &seg.verbatim
    }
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
                let text = seg_text(seg, opts.use_edited_if_available);
                let line = if opts.include_speaker {
                    format!("{}: {}", speaker_name(seg), text)
                } else {
                    text.to_string()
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
                let text = seg_text(seg, opts.use_edited_if_available);
                let line = if opts.include_speaker {
                    format!("{}: {}", speaker_name(seg), text)
                } else {
                    text.to_string()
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
                    lines.push(format!("{}{}{}", ts, spk, seg_text(seg, opts.use_edited_if_available)));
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
                        seg_text(seg, opts.use_edited_if_available)
                    ));
                }
            }
            lines.join("\n")
        }
    };

    ExportPreview {
        format: opts.format.clone(),
        content,
        warnings,
    }
}

#[derive(Debug, Error)]
pub enum ExportWriteError {
    #[error("Export target already exists (overwrite requires explicit confirmation): {0}")]
    AlreadyExists(PathBuf),
    #[error("Refusing to write export inside the original recordings store: {0}")]
    ProtectedPath(PathBuf),
    #[error("Export IO error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExportWriteResult {
    pub path: String,
    pub format: String,
    pub bytes: u64,
    pub sha256: String,
    pub overwritten: bool,
    pub warnings: Vec<String>,
}

pub fn file_extension(format: &str) -> &'static str {
    match format {
        "txt" => "txt",
        "json" => "json",
        "srt" => "srt",
        "vtt" => "vtt",
        _ => "md",
    }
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

/// Write an already-rendered export (the SAME `ExportPreview` that the UI previewed) to disk.
///
/// - Refuses to overwrite an existing file unless `allow_overwrite` is true (no silent overwrite).
/// - Refuses to write inside `protected_root` (the original recordings store is never modified).
/// - Writes to a temp file first, then publishes it atomically.
pub fn write_export(
    preview: &ExportPreview,
    dest: &Path,
    allow_overwrite: bool,
    protected_root: Option<&Path>,
) -> Result<ExportWriteResult, ExportWriteError> {
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    fs::create_dir_all(&parent)?;
    let parent_norm = normalize_dir(&parent);
    if let Some(root) = protected_root {
        if parent_norm.starts_with(normalize_dir(root)) {
            return Err(ExportWriteError::ProtectedPath(dest.to_path_buf()));
        }
    }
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
        sha256: hex::encode(hasher.finalize()),
        overwritten: existed,
        warnings: preview.warnings.clone(),
    })
}
