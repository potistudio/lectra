//! Offline local audio file import (SPEC-01 §3.3: WAV/FLAC/MP3/OGG/M4A/AAC と MP4/MOV 動画の取り込み).
//!
//! Validation is layered: extension allow-list -> magic-header sniffing (extension and content
//! must agree) -> size bounds -> best-effort header parsing for sample rate / channels /
//! duration. Values that cannot be determined from the header are reported as unknown
//! (`None`) rather than invented. The original file is copied (never modified) into the
//! session store while being SHA-256 hashed, and the resulting chunk is registered.

use crate::models::{AudioChunk, RecordingState, SessionMetadata, SessionSource};
use crate::storage::{LocalStore, StorageError};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use thiserror::Error;

/// Default upper bound: 4 GiB (a 90-minute 48 kHz stereo 24-bit WAV is ~1.5 GB).
pub const DEFAULT_MAX_IMPORT_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MIN_IMPORT_BYTES: u64 = 64;
const HEADER_PROBE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioFormat {
    Wav,
    Flac,
    Mp3,
    Ogg,
    M4a,
    /// QuickTime movie. Kept apart from `M4a`: decoders reject PCM-in-MOV under an .m4a name.
    Mov,
    Aac,
}

impl AudioFormat {
    pub fn from_extension(ext: &str) -> Option<Self> {
        match ext.to_ascii_lowercase().as_str() {
            "wav" | "wave" => Some(Self::Wav),
            "flac" => Some(Self::Flac),
            "mp3" => Some(Self::Mp3),
            "ogg" => Some(Self::Ogg),
            "m4a" | "mp4" => Some(Self::M4a),
            "mov" => Some(Self::Mov),
            "aac" => Some(Self::Aac),
            _ => None,
        }
    }

    pub fn mime_type(&self) -> &'static str {
        match self {
            Self::Wav => "audio/wav",
            Self::Flac => "audio/flac",
            Self::Mp3 => "audio/mpeg",
            Self::Ogg => "audio/ogg",
            Self::M4a => "audio/mp4",
            Self::Mov => "video/quicktime",
            Self::Aac => "audio/aac",
        }
    }

    pub fn extension(&self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::Flac => "flac",
            Self::Mp3 => "mp3",
            Self::Ogg => "ogg",
            Self::M4a => "m4a",
            Self::Mov => "mov",
            Self::Aac => "aac",
        }
    }
}

#[derive(Debug, Error)]
pub enum ImportError {
    #[error("Unsupported file extension '{0}' (supported: wav, flac, mp3, ogg, m4a, aac, mp4, mov)")]
    UnsupportedExtension(String),
    #[error("File content does not look like {expected:?} audio (header mismatch)")]
    HeaderMismatch { expected: AudioFormat },
    #[error("動画に音声トラックがありません / The video has no audio track")]
    NoAudioTrack,
    #[error("File is too small to be valid audio ({0} bytes)")]
    TooSmall(u64),
    #[error("File exceeds the import size limit ({size} > {limit} bytes)")]
    TooLarge { size: u64, limit: u64 },
    #[error("Not a regular file: {0}")]
    NotAFile(String),
    #[error("Malformed {0:?} header: {1}")]
    Malformed(AudioFormat, String),
    #[error("IO error: {0}")]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Storage(#[from] StorageError),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ProbedAudio {
    pub format: AudioFormat,
    pub bytes: u64,
    pub sample_rate: Option<u32>,
    pub channels: Option<u16>,
    /// `None` when the duration cannot be derived from headers without decoding.
    pub duration_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportResult {
    pub session: SessionMetadata,
    pub chunk: AudioChunk,
    pub probe: ProbedAudio,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ImportOptions {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub course_id: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    /// Optional SHA-256 the caller expects (e.g. from a checksum file); mismatch aborts import.
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub max_bytes: Option<u64>,
}

/// (sample_rate, channels, duration_ms) as far as the header tells; `None` = unknown.
type HeaderInfo = (Option<u32>, Option<u16>, Option<i64>);

fn u16le(b: &[u8], o: usize) -> Option<u16> {
    b.get(o..o + 2).map(|s| u16::from_le_bytes([s[0], s[1]]))
}
fn u32le(b: &[u8], o: usize) -> Option<u32> {
    b.get(o..o + 4).map(|s| u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}
fn u32be(b: &[u8], o: usize) -> Option<u32> {
    b.get(o..o + 4).map(|s| u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
}
fn u64be(b: &[u8], o: usize) -> Option<u64> {
    b.get(o..o + 8).map(|s| {
        let mut a = [0u8; 8];
        a.copy_from_slice(s);
        u64::from_be_bytes(a)
    })
}

/// Sniff the container from its magic bytes.
pub fn sniff_format(header: &[u8]) -> Option<AudioFormat> {
    if header.len() >= 12 && &header[0..4] == b"RIFF" && &header[8..12] == b"WAVE" {
        return Some(AudioFormat::Wav);
    }
    if header.len() >= 4 && &header[0..4] == b"fLaC" {
        return Some(AudioFormat::Flac);
    }
    if header.len() >= 12 && &header[4..8] == b"ftyp" {
        return Some(if &header[8..12] == b"qt  " { AudioFormat::Mov } else { AudioFormat::M4a });
    }
    if header.starts_with(b"OggS") {
        return Some(AudioFormat::Ogg);
    }
    if header.len() >= 7 && header[0] == 0xFF && header[1] & 0xF6 == 0xF0 {
        return Some(AudioFormat::Aac);
    }
    if header.len() >= 3 && &header[0..3] == b"ID3" {
        return Some(AudioFormat::Mp3);
    }
    if header.len() >= 2 && header[0] == 0xFF && (header[1] & 0xE0) == 0xE0 {
        return Some(AudioFormat::Mp3);
    }
    // FLAC/WAV with leading ID3 tag are rare; we treat ID3 as MP3 above deliberately.
    None
}

fn probe_wav(file: &mut fs::File, size: u64) -> Result<HeaderInfo, ImportError> {
    let mut pos: u64 = 12;
    let mut fmt: Option<(u16, u32, u16, u32)> = None; // channels, rate, bits, byte_rate
    let mut data_len: Option<u64> = None;
    while pos + 8 <= size {
        file.seek(SeekFrom::Start(pos))?;
        let mut hdr = [0u8; 8];
        file.read_exact(&mut hdr)?;
        let id = &hdr[0..4];
        let len = u32le(&hdr, 4).unwrap_or(0) as u64;
        if id == b"fmt " {
            let mut body = vec![0u8; len.min(64) as usize];
            file.read_exact(&mut body)?;
            if body.len() < 16 {
                return Err(ImportError::Malformed(AudioFormat::Wav, "fmt chunk too short".into()));
            }
            fmt = Some((
                u16le(&body, 2).unwrap_or(0),
                u32le(&body, 4).unwrap_or(0),
                u16le(&body, 14).unwrap_or(0),
                u32le(&body, 8).unwrap_or(0),
            ));
        } else if id == b"data" {
            // Streaming writers may leave 0 / 0xFFFFFFFF; clamp to what is actually present.
            let available = size.saturating_sub(pos + 8);
            data_len = Some(if len == 0 || len == u32::MAX as u64 { available } else { len.min(available) });
        }
        if fmt.is_some() && data_len.is_some() {
            break;
        }
        pos += 8 + len + (len & 1);
    }
    let (channels, rate, _bits, byte_rate) =
        fmt.ok_or_else(|| ImportError::Malformed(AudioFormat::Wav, "missing fmt chunk".into()))?;
    if channels == 0 || rate == 0 {
        return Err(ImportError::Malformed(AudioFormat::Wav, "zero channels or sample rate".into()));
    }
    let data_len =
        data_len.ok_or_else(|| ImportError::Malformed(AudioFormat::Wav, "missing data chunk".into()))?;
    let duration = if byte_rate > 0 {
        Some((data_len as u128 * 1000 / byte_rate as u128) as i64)
    } else {
        None
    };
    Ok((Some(rate), Some(channels), duration))
}

fn probe_flac(head: &[u8]) -> Result<HeaderInfo, ImportError> {
    // fLaC + METADATA_BLOCK_HEADER(4) + STREAMINFO(34); STREAMINFO must be the first block.
    if head.len() < 4 + 4 + 18 || (head[4] & 0x7F) != 0 {
        return Err(ImportError::Malformed(AudioFormat::Flac, "missing STREAMINFO".into()));
    }
    let si = &head[8..];
    let rate = ((si[10] as u32) << 12) | ((si[11] as u32) << 4) | ((si[12] as u32) >> 4);
    let channels = (((si[12] >> 1) & 0x07) + 1) as u16;
    let total_samples = (((si[13] & 0x0F) as u64) << 32)
        | ((si[14] as u64) << 24)
        | ((si[15] as u64) << 16)
        | ((si[16] as u64) << 8)
        | (si[17] as u64);
    if rate == 0 {
        return Err(ImportError::Malformed(AudioFormat::Flac, "sample rate is 0".into()));
    }
    let duration = if total_samples > 0 {
        Some((total_samples as u128 * 1000 / rate as u128) as i64)
    } else {
        None // unknown total samples is legal in FLAC
    };
    Ok((Some(rate), Some(channels), duration))
}

fn probe_mp3(head: &[u8]) -> HeaderInfo {
    let mut off = 0usize;
    if head.len() >= 10 && &head[0..3] == b"ID3" {
        let sz = ((head[6] as usize & 0x7F) << 21)
            | ((head[7] as usize & 0x7F) << 14)
            | ((head[8] as usize & 0x7F) << 7)
            | (head[9] as usize & 0x7F);
        off = 10 + sz;
    }
    let mut i = off;
    while i + 4 <= head.len() {
        if head[i] == 0xFF && (head[i + 1] & 0xE0) == 0xE0 {
            let version = (head[i + 1] >> 3) & 0x03; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
            let rate_idx = (head[i + 2] >> 2) & 0x03;
            let mode = (head[i + 3] >> 6) & 0x03;
            let base = match rate_idx {
                0 => 44_100,
                1 => 48_000,
                2 => 32_000,
                _ => {
                    i += 1;
                    continue;
                }
            };
            let rate = match version {
                3 => base,
                2 => base / 2,
                0 => base / 4,
                _ => {
                    i += 1;
                    continue;
                }
            };
            let channels = if mode == 3 { 1 } else { 2 };
            // Duration requires frame scanning / Xing header; report unknown instead of guessing.
            return (Some(rate), Some(channels), None);
        }
        i += 1;
    }
    (None, None, None)
}

fn probe_ogg(head: &[u8]) -> Result<HeaderInfo, ImportError> {
    let identification = head.get(27 + usize::from(head[26])..).filter(|packet| {
        packet.len() >= 30 && packet.starts_with(b"\x01vorbis")
    }).ok_or_else(|| ImportError::Malformed(AudioFormat::Ogg, "expected Ogg Vorbis audio".into()))?;
    Ok((u32le(identification, 12), Some(u16::from(identification[11])), None))
}

/// Minimal ISO-BMFF walk for M4A / MP4 / MOV: moov/mvhd for duration; moov/trak/.../stsd/mp4a for rate & channels.
fn probe_m4a(file: &mut fs::File, size: u64) -> Result<HeaderInfo, ImportError> {
    fn walk(
        file: &mut fs::File,
        start: u64,
        end: u64,
        depth: u32,
        out: &mut HeaderInfo,
        tracks: &mut (bool, bool),
    ) -> std::io::Result<()> {
        let mut pos = start;
        while pos + 8 <= end && depth < 8 {
            file.seek(SeekFrom::Start(pos))?;
            let mut hdr = [0u8; 16];
            let n = file.read(&mut hdr)?;
            if n < 8 {
                break;
            }
            let mut len = u32be(&hdr, 0).unwrap_or(0) as u64;
            let kind = [hdr[4], hdr[5], hdr[6], hdr[7]];
            let mut hdr_len = 8u64;
            if len == 1 && n >= 16 {
                len = u64be(&hdr, 8).unwrap_or(0);
                hdr_len = 16;
            } else if len == 0 {
                len = end - pos;
            }
            if len < hdr_len || pos + len > end {
                break;
            }
            let body_start = pos + hdr_len;
            let body_len = len - hdr_len;
            match &kind {
                b"moov" | b"trak" | b"mdia" | b"minf" | b"stbl" => {
                    walk(file, body_start, body_start + body_len, depth + 1, out, tracks)?;
                }
                b"hdlr" if body_len >= 12 => {
                    let mut b = [0u8; 12];
                    file.seek(SeekFrom::Start(body_start))?;
                    file.read_exact(&mut b)?;
                    match &b[8..12] {
                        b"soun" => tracks.0 = true,
                        b"vide" => tracks.1 = true,
                        _ => {}
                    }
                }
                b"mvhd" => {
                    let mut b = vec![0u8; body_len.min(40) as usize];
                    file.seek(SeekFrom::Start(body_start))?;
                    file.read_exact(&mut b)?;
                    let (timescale, duration) = if b.first() == Some(&1) {
                        (u32be(&b, 20).map(|v| v as u64), u64be(&b, 24))
                    } else {
                        (u32be(&b, 12).map(|v| v as u64), u32be(&b, 16).map(|v| v as u64))
                    };
                    if let (Some(ts), Some(d)) = (timescale, duration) {
                        if ts > 0 && d > 0 && d != u32::MAX as u64 && d != u64::MAX {
                            out.2 = Some((d as u128 * 1000 / ts as u128) as i64);
                        }
                    }
                }
                b"stsd" if out.0.is_none() => {
                    // version/flags(4) entry_count(4) then sample entry: size(4) type(4)
                    // reserved(6) dref(2) reserved(8) channelcount(2) samplesize(2) pre(2) res(2) samplerate(4, 16.16)
                    let mut b = vec![0u8; body_len.min(48) as usize];
                    file.seek(SeekFrom::Start(body_start))?;
                    file.read_exact(&mut b)?;
                    if b.len() >= 44 && matches!(&b[12..16], b"mp4a" | b"alac" | b"Opus" | b"fLaC" | b"sowt" | b"twos") {
                        let ch = u16::from_be_bytes([b[32], b[33]]);
                        let rate = u32be(&b, 40).unwrap_or(0) >> 16;
                        if ch > 0 {
                            out.1 = Some(ch);
                        }
                        if rate > 0 {
                            out.0 = Some(rate);
                        }
                    }
                }
                _ => {}
            }
            pos += len;
        }
        Ok(())
    }
    let mut out = (None, None, None);
    // (has audio track, has video track)
    let mut tracks = (false, false);
    walk(file, 0, size, 0, &mut out, &mut tracks)?;
    if tracks == (false, true) {
        return Err(ImportError::NoAudioTrack);
    }
    Ok(out)
}

/// Validate and probe an audio file without importing it.
pub fn probe_audio_file(path: &Path, max_bytes: u64) -> Result<ProbedAudio, ImportError> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_string();
    let expected = AudioFormat::from_extension(&ext).ok_or(ImportError::UnsupportedExtension(ext))?;

    let meta = fs::metadata(path)?;
    if !meta.is_file() {
        return Err(ImportError::NotAFile(path.display().to_string()));
    }
    let size = meta.len();
    if size < MIN_IMPORT_BYTES {
        return Err(ImportError::TooSmall(size));
    }
    if size > max_bytes {
        return Err(ImportError::TooLarge { size, limit: max_bytes });
    }

    let mut file = fs::File::open(path)?;
    let mut head = vec![0u8; HEADER_PROBE_BYTES.min(size as usize)];
    file.read_exact(&mut head)?;
    let actual = match sniff_format(&head) {
        Some(found) if found == expected => found,
        // MP4 and QuickTime share one container family; extensions are used interchangeably.
        Some(found @ (AudioFormat::M4a | AudioFormat::Mov))
            if matches!(expected, AudioFormat::M4a | AudioFormat::Mov | AudioFormat::Aac) => found,
        _ => return Err(ImportError::HeaderMismatch { expected }),
    };

    let (sample_rate, channels, duration_ms) = match actual {
        AudioFormat::Wav => probe_wav(&mut file, size)?,
        AudioFormat::Flac => probe_flac(&head)?,
        AudioFormat::Mp3 => probe_mp3(&head),
        AudioFormat::Ogg => probe_ogg(&head)?,
        AudioFormat::M4a | AudioFormat::Mov => probe_m4a(&mut file, size)?,
        AudioFormat::Aac => (None, None, None),
    };
    Ok(ProbedAudio {
        format: actual,
        bytes: size,
        sample_rate,
        channels,
        duration_ms,
    })
}

/// Import a local audio file as a new `SessionSource::File` session. Fully offline.
pub fn import_audio_file(
    store: &LocalStore,
    path: &Path,
    opts: &ImportOptions,
) -> Result<ImportResult, ImportError> {
    import_audio_file_localized(store, path, opts, "ja")
}

/// Locale-aware variant: `locale == "en"` emits English warnings.
pub fn import_audio_file_localized(
    store: &LocalStore,
    path: &Path,
    opts: &ImportOptions,
    locale: &str,
) -> Result<ImportResult, ImportError> {
    let probe = probe_audio_file(path, opts.max_bytes.unwrap_or(DEFAULT_MAX_IMPORT_BYTES))?;
    let mut warnings = Vec::new();
    if probe.duration_ms.is_none() {
        warnings.push(crate::messages::duration_unknown(locale).to_string());
    }
    if probe.sample_rate.is_none() || probe.channels.is_none() {
        warnings.push(crate::messages::sample_unknown(locale).to_string());
    }

    let title = opts
        .title
        .clone()
        .filter(|t| !t.trim().is_empty())
        .or_else(|| path.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .unwrap_or_else(|| "Imported audio".into());

    let mut session = store.create_session(
        &title,
        SessionSource::File,
        opts.course_id.clone(),
        opts.tags.clone(),
        RecordingState::Finalizing,
    )?;

    let duration = probe.duration_ms.unwrap_or(0);
    let chunk = match store.register_audio_file(
        &session.session_id,
        "file",
        path,
        0,
        duration,
        probe.sample_rate.unwrap_or(0) as i32,
        probe.channels.unwrap_or(0) as i32,
        probe.format.mime_type(),
        probe.format.extension(),
        opts.expected_sha256.as_deref(),
    ) {
        Ok(c) => c,
        Err(e) => {
            // Do not leave an empty half-imported session behind.
            let _ = store.delete_session(&session.session_id, crate::models::DeleteMode::Hard);
            return Err(e.into());
        }
    };

    // Post-copy integrity check: re-hash the stored copy.
    if !store.verify_chunk(&chunk)? {
        let _ = store.delete_session(&session.session_id, crate::models::DeleteMode::Hard);
        return Err(StorageError::Conflict("stored copy failed SHA-256 verification".into()).into());
    }

    session.duration_ms = duration;
    store.save_session(&session)?;
    session = store.set_recording_state(&session.session_id, RecordingState::Finalized)?;

    Ok(ImportResult {
        session,
        chunk,
        probe,
        warnings,
    })
}
