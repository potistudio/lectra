//! Assemble a playable audio file for a session (desktop `<audio>` playback).
//!
//! - Recorded sessions: PCM WAV chunks are concatenated in timeline order into ONE WAV; gaps
//!   between chunks (`start_ms` beyond the previous end) are filled with silence so transcript
//!   timestamps line up with the player position.
//! - Imported sessions (single mp3/m4a/flac chunk): converted to 16 kHz mono WAV with macOS
//!   `/usr/bin/afconvert` when available, otherwise the original bytes are returned with their
//!   real MIME type.

use crate::audio_capture::{encode_wav_pcm16, parse_pcm_wav};
use crate::models::AudioChunk;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use thiserror::Error;

/// Upper bound for the assembled payload (it travels to the WebView as base64).
pub const MAX_PLAYBACK_BYTES: u64 = 768 * 1024 * 1024;
/// Silence inserted for a single gap is capped (corrupt metadata must not allocate GBs).
const MAX_GAP_MS: i64 = 6 * 60 * 60 * 1000;
const WAVEFORM_POINTS: usize = 32_768;

#[derive(Debug, Error)]
pub enum SessionAudioError {
    #[error("session has no audio")]
    NoAudio,
    #[error("audio chunk path is invalid: {0}")]
    InvalidPath(String),
    #[error("session audio is too large for in-app playback ({0} bytes)")]
    TooLarge(u64),
    #[error("cannot assemble session audio: {0}")]
    Unsupported(String),
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone)]
pub struct SessionAudio {
    pub mime_type: String,
    pub bytes: Vec<u8>,
    pub duration_ms: Option<i64>,
    /// True when the bytes were produced by conversion/assembly (not the stored original).
    pub converted: bool,
}

impl SessionAudio {
    /// Summarize the exact PCM16 playback timeline without allocating another audio buffer.
    /// Other formats are decoded by the WebView.
    pub fn waveform_peaks(&self) -> Option<Vec<f32>> {
        let pcm = parse_pcm_wav(&self.bytes)?;
        if pcm.bits_per_sample != 16 {
            return None;
        }
        let frame_bytes = usize::from(pcm.channels) * 2;
        let frames = pcm.data.len() / frame_bytes;
        let count = frames.min(WAVEFORM_POINTS);
        let peaks = (0..count)
            .map(|i| {
                let start = i * frames / count * frame_bytes;
                let end = (i + 1) * frames / count * frame_bytes;
                let peak = pcm.data[start..end]
                    .chunks_exact(2)
                    .map(|sample| i16::from_le_bytes([sample[0], sample[1]]).unsigned_abs())
                    .max()
                    .unwrap_or_default();
                f32::from(peak) / 32_768.0
            })
            .collect();
        Some(peaks)
    }
}

pub(crate) fn chunk_file(session_dir: &Path, chunk: &AudioChunk) -> Result<PathBuf, SessionAudioError> {
    let rel = Path::new(&chunk.relative_path);
    let safe = !rel.is_absolute() && rel.components().all(|c| matches!(c, Component::Normal(_)));
    if !safe {
        return Err(SessionAudioError::InvalidPath(chunk.relative_path.clone()));
    }
    Ok(session_dir.join(rel))
}

/// Build the playable audio for `chunks` (as stored under `session_dir`).
pub fn assemble(chunks: &[AudioChunk], session_dir: &Path, tmp_dir: &Path) -> Result<SessionAudio, SessionAudioError> {
    if chunks.is_empty() {
        return Err(SessionAudioError::NoAudio);
    }
    let total: u64 = chunks.iter().map(|c| c.bytes.max(0) as u64).sum();
    if total > MAX_PLAYBACK_BYTES {
        return Err(SessionAudioError::TooLarge(total));
    }
    let mut ordered: Vec<&AudioChunk> = chunks.iter().collect();
    ordered.sort_by_key(|c| (c.start_ms, c.end_ms));

    let files: Vec<Vec<u8>> = ordered
        .iter()
        .map(|c| chunk_file(session_dir, c).and_then(|p| Ok(fs::read(p)?)))
        .collect::<Result<_, _>>()?;

    if files.iter().all(|b| parse_pcm_wav(b).is_some()) {
        let mut tracks: Vec<&str> = ordered.iter().map(|c| c.track_id.as_str()).collect();
        tracks.sort_unstable();
        tracks.dedup();
        if tracks.len() > 1 {
            return mix_tracks(&tracks, &ordered, &files);
        }
        return concat_wavs(&ordered, &files);
    }
    if ordered.len() == 1 {
        let chunk = ordered[0];
        let src = chunk_file(session_dir, chunk)?;
        if let Some(wav) = convert_with_afconvert(&src, tmp_dir) {
            let duration_ms = parse_pcm_wav(&wav).map(|p| pcm_duration_ms(&p));
            return Ok(SessionAudio { mime_type: "audio/wav".into(), bytes: wav, duration_ms, converted: true });
        }
        let bytes = files.into_iter().next().unwrap_or_default();
        return Ok(SessionAudio {
            mime_type: chunk.mime_type.clone(),
            bytes,
            duration_ms: Some(chunk.end_ms - chunk.start_ms).filter(|d| *d > 0),
            converted: false,
        });
    }
    Err(SessionAudioError::Unsupported(
        "multiple chunks in compressed or non-PCM formats cannot be concatenated".into(),
    ))
}

fn pcm_duration_ms(p: &crate::audio_capture::PcmWav<'_>) -> i64 {
    let frame = (p.channels as u64 * (p.bits_per_sample as u64 / 8).max(1)).max(1);
    (p.data.len() as u64 / frame * 1000 / p.sample_rate.max(1) as u64) as i64
}

fn concat_wavs(ordered: &[&AudioChunk], files: &[Vec<u8>]) -> Result<SessionAudio, SessionAudioError> {
    let parsed: Vec<_> = files.iter().filter_map(|b| parse_pcm_wav(b)).collect();
    let first = &parsed[0];
    let (rate, channels, bits) = (first.sample_rate, first.channels, first.bits_per_sample);
    if bits != 16 || parsed.iter().any(|p| (p.sample_rate, p.channels, p.bits_per_sample) != (rate, channels, bits)) {
        if parsed.len() == 1 {
            return Ok(SessionAudio {
                mime_type: "audio/wav".into(),
                duration_ms: Some(pcm_duration_ms(first)),
                bytes: files[0].clone(),
                converted: false,
            });
        }
        return Err(SessionAudioError::Unsupported("chunks use different PCM formats".into()));
    }
    let frame_bytes = channels as usize * 2;
    let mut samples: Vec<i16> = Vec::new();
    let mut cursor_ms: i64 = ordered[0].start_ms.max(0);
    let leading = ms_to_frames(cursor_ms.min(MAX_GAP_MS), rate) * channels as usize;
    samples.resize(leading, 0);
    for (chunk, pcm) in ordered.iter().zip(parsed.iter()) {
        let gap = chunk.start_ms - cursor_ms;
        if gap > 20 {
            let add = ms_to_frames(gap.min(MAX_GAP_MS), rate) * channels as usize;
            if (samples.len() + add) as u64 * 2 > MAX_PLAYBACK_BYTES {
                return Err(SessionAudioError::TooLarge((samples.len() + add) as u64 * 2));
            }
            samples.resize(samples.len() + add, 0);
            cursor_ms = chunk.start_ms;
        }
        let usable = pcm.data.len() / frame_bytes * frame_bytes;
        samples.extend(pcm.data[..usable].chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])));
        cursor_ms += (usable / frame_bytes) as i64 * 1000 / rate as i64;
    }
    let duration_ms = (samples.len() / channels as usize) as i64 * 1000 / rate as i64;
    Ok(SessionAudio {
        mime_type: "audio/wav".into(),
        bytes: encode_wav_pcm16(&samples, rate, channels),
        duration_ms: Some(duration_ms),
        converted: ordered.len() > 1,
    })
}

/// Several tracks recorded at the same time (e.g. Zoom + own microphone): lay out each track on
/// the session timeline and sum them (clipped) so playback hears both, in sync.
fn mix_tracks(tracks: &[&str], ordered: &[&AudioChunk], files: &[Vec<u8>]) -> Result<SessionAudio, SessionAudioError> {
    let mut mixed: Vec<i32> = Vec::new();
    let mut format: Option<(u32, u16)> = None;
    for track in tracks {
        let (chunks, bytes): (Vec<&AudioChunk>, Vec<Vec<u8>>) = ordered
            .iter()
            .zip(files)
            .filter(|(c, _)| c.track_id == *track)
            .map(|(c, b)| (*c, b.clone()))
            .unzip();
        let one = concat_wavs(&chunks, &bytes)?;
        let pcm = parse_pcm_wav(&one.bytes).ok_or_else(|| SessionAudioError::Unsupported("track is not PCM".into()))?;
        let fmt = (pcm.sample_rate, pcm.channels);
        if *format.get_or_insert(fmt) != fmt || pcm.bits_per_sample != 16 {
            return Err(SessionAudioError::Unsupported("tracks use different PCM formats".into()));
        }
        let samples = pcm.data.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as i32);
        for (i, v) in samples.enumerate() {
            if i < mixed.len() {
                mixed[i] += v;
            } else {
                mixed.push(v);
            }
        }
    }
    let (rate, channels) = format.ok_or(SessionAudioError::NoAudio)?;
    let samples: Vec<i16> = mixed.into_iter().map(|v| v.clamp(i16::MIN as i32, i16::MAX as i32) as i16).collect();
    let duration_ms = (samples.len() / channels.max(1) as usize) as i64 * 1000 / rate.max(1) as i64;
    Ok(SessionAudio {
        mime_type: "audio/wav".into(),
        bytes: encode_wav_pcm16(&samples, rate, channels),
        duration_ms: Some(duration_ms),
        converted: true,
    })
}

fn ms_to_frames(ms: i64, rate: u32) -> usize {
    (ms.max(0) as u64 * rate as u64 / 1000) as usize
}

/// macOS only: decode mp3/m4a/flac/etc. to 16 kHz mono PCM WAV with the system `afconvert`.
pub(crate) fn convert_with_afconvert(src: &Path, tmp_dir: &Path) -> Option<Vec<u8>> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let tool = Path::new("/usr/bin/afconvert");
    if !tool.is_file() {
        return None;
    }
    fs::create_dir_all(tmp_dir).ok()?;
    let out = tmp_dir.join(format!("playback-{}.wav", uuid::Uuid::new_v4()));
    let status = Command::new(tool)
        .arg("-f")
        .arg("WAVE")
        .arg("-d")
        .arg("LEI16@16000")
        .arg("-c")
        .arg("1")
        .arg(src)
        .arg(&out)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .ok();
    let bytes = if status.map(|s| s.success()).unwrap_or(false) { fs::read(&out).ok() } else { None };
    let _ = fs::remove_file(&out);
    bytes.filter(|b| parse_pcm_wav(b).is_some() && (b.len() as u64) <= MAX_PLAYBACK_BYTES)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(start: i64, end: i64, rel: &str, bytes: i64) -> AudioChunk {
        AudioChunk {
            chunk_id: rel.into(),
            session_id: "s".into(),
            track_id: "mic".into(),
            start_ms: start,
            end_ms: end,
            sha256: String::new(),
            bytes,
            mime_type: "audio/wav".into(),
            sample_rate: 16_000,
            channels: 1,
            gap_before_ms: 0,
            relative_path: rel.into(),
        }
    }

    #[test]
    fn concatenates_with_silence_for_gaps_and_rejects_traversal() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("audio/mic")).unwrap();
        let a = encode_wav_pcm16(&vec![1000i16; 16_000], 16_000, 1); // 1 s
        let b = encode_wav_pcm16(&vec![-1000i16; 8_000], 16_000, 1); // 0.5 s
        fs::write(dir.path().join("audio/mic/a.wav"), &a).unwrap();
        fs::write(dir.path().join("audio/mic/b.wav"), &b).unwrap();
        let chunks = vec![chunk(2_000, 2_500, "audio/mic/b.wav", b.len() as i64), chunk(0, 1_000, "audio/mic/a.wav", a.len() as i64)];
        let out = assemble(&chunks, dir.path(), &dir.path().join("tmp")).unwrap();
        assert_eq!(out.mime_type, "audio/wav");
        assert_eq!(out.duration_ms, Some(2_500));
        let p = parse_pcm_wav(&out.bytes).unwrap();
        assert_eq!(p.data.len(), 40_000 * 2);
        let peaks = out.waveform_peaks().unwrap();
        assert_eq!(peaks.len(), WAVEFORM_POINTS);
        assert_eq!(peaks[0], 1000.0 / 32_768.0);
        assert_eq!(peaks[WAVEFORM_POINTS / 2], 0.0);
        assert_eq!(peaks[WAVEFORM_POINTS - 1], peaks[0]);

        let evil = vec![chunk(0, 1, "../../etc/passwd", 1)];
        assert!(matches!(assemble(&evil, dir.path(), dir.path()), Err(SessionAudioError::InvalidPath(_))));
        assert!(matches!(assemble(&[], dir.path(), dir.path()), Err(SessionAudioError::NoAudio)));
    }

    #[test]
    fn waveform_preserves_peaks_in_either_channel_and_short_audio() {
        let audio = SessionAudio {
            mime_type: "audio/wav".into(),
            bytes: encode_wav_pcm16(&[0, i16::MIN, 8192, 0, 0, 0], 16_000, 2),
            duration_ms: None,
            converted: false,
        };
        assert_eq!(audio.waveform_peaks().unwrap(), vec![1.0, 0.25, 0.0]);
    }

    #[test]
    fn simultaneous_tracks_are_mixed_on_one_timeline() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("audio/zoom")).unwrap();
        fs::create_dir_all(dir.path().join("audio/mic")).unwrap();
        let z = encode_wav_pcm16(&vec![1000i16; 16_000], 16_000, 1); // 0..1 s
        let m = encode_wav_pcm16(&vec![500i16; 8_000], 16_000, 1); // 0..0.5 s
        fs::write(dir.path().join("audio/zoom/z.wav"), &z).unwrap();
        fs::write(dir.path().join("audio/mic/m.wav"), &m).unwrap();
        let mut zc = chunk(0, 1_000, "audio/zoom/z.wav", z.len() as i64);
        zc.track_id = "zoom".into();
        let mc = chunk(0, 500, "audio/mic/m.wav", m.len() as i64);
        let out = assemble(&[zc, mc], dir.path(), &dir.path().join("tmp")).unwrap();
        // not concatenated (1.5 s) but overlaid (1 s)
        assert_eq!(out.duration_ms, Some(1_000));
        let p = parse_pcm_wav(&out.bytes).unwrap();
        let s: Vec<i16> = p.data.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]])).collect();
        assert_eq!((s[0], s[7_999], s[8_000], s[15_999]), (1500, 1500, 1000, 1000));
    }
}
