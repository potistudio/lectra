//! Live microphone capture (SPEC-01 §3.3).
//!
//! - `CaptureSource::DefaultInput` opens the OS default input device through `cpal`
//!   (CoreAudio on macOS, WASAPI on Windows, ALSA/Pulse on Linux) on a dedicated thread that owns
//!   the (non-`Send`) stream.
//! - `CaptureSource::ProcessLoopback { pid }` (Windows only) captures ONLY the audio rendered by
//!   that process tree through WASAPI process loopback (used for Zoom). Other apps, system sounds
//!   and the microphone are not included. Silent stretches (no packets) are filled with silence
//!   so the recorded timeline keeps wall-clock time.
//! - `CaptureSource::Synthetic` runs the exact same pipeline without any device; samples are fed
//!   with [`CaptureHandle::push_samples`]. Used by headless unit tests (no microphone needed).
//!
//! Pipeline (capture thread): interleaved f32 → mono downmix → linear resample to 16 kHz →
//! i16 PCM accumulator → a 16 kHz mono 16-bit WAV chunk is handed to the [`ChunkSink`] every
//! 30 s of *recorded* audio. `pause` and `stop` flush whatever is buffered, so stopping always
//! persists the tail of the recording. While paused, samples are discarded (silence is fine and
//! never an error).
//!
//! The device callback never blocks or allocates large buffers on the audio thread beyond a copy
//! of the delivered frames; data is moved to the capture thread through a bounded channel and
//! dropped (counted) if that thread falls behind.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

pub const TARGET_SAMPLE_RATE: u32 = 16_000;
pub const CHUNK_MS: i64 = 30_000;
pub const LEVEL_HISTORY: usize = 128;
const CHUNK_SAMPLES: usize = (TARGET_SAMPLE_RATE as i64 * CHUNK_MS / 1000) as usize;
const CHANNEL_CAPACITY: usize = 512;
/// Window used for one RMS level reading (80 ms at 16 kHz -> ~10.2 s across 128 bars).
/// Larger windows keep the live waveform calm instead of scrolling past in ~1 s.
const LEVEL_WINDOW: usize = (TARGET_SAMPLE_RATE as usize * 80) / 1000;
const LIVE_WINDOW: usize = TARGET_SAMPLE_RATE as usize * 8;
const LIVE_BUFFER: usize = LIVE_WINDOW * 4;
/// Minimum buffered audio before emitting an interim (non-committed) live preview (~0.6 s).
const LIVE_PREVIEW_MIN: usize = (TARGET_SAMPLE_RATE as usize * 6) / 10;
/// Minimum new audio since the previous preview before re-transcribing the growing window (~0.35 s).
const LIVE_PREVIEW_STEP: usize = (TARGET_SAMPLE_RATE as usize * 35) / 100;
/// Minimum buffered audio before committing early on a speech pause (~2.0 s).
const LIVE_VAD_MIN_COMMIT: usize = TARGET_SAMPLE_RATE as usize * 2;
/// Trailing silence duration treated as an utterance boundary (~0.45 s).
const LIVE_VAD_SILENCE: usize = (TARGET_SAMPLE_RATE as usize * 45) / 100;
/// RMS threshold (i16 scale, ~-44 dBFS) below which trailing audio counts as silence.
const LIVE_VAD_SILENCE_RMS: f32 = 200.0;

#[derive(Default)]
struct LiveAudio {
    samples: VecDeque<i16>,
    end_frame: u64,
}

pub(crate) struct LiveAudioWindow {
    pub start_frame: u64,
    pub end_frame: u64,
    pub samples: Vec<i16>,
    /// True when the window should advance `next_frame` and be appended to committed segments;
    /// false for an interim preview of the still-growing utterance.
    pub commit: bool,
}

impl LiveAudio {
    fn push(&mut self, samples: &[i16]) {
        self.end_frame += samples.len() as u64;
        let drop = (self.samples.len() + samples.len()).saturating_sub(LIVE_BUFFER);
        let from_buffer = drop.min(self.samples.len());
        self.samples.drain(..from_buffer);
        self.samples.extend(&samples[drop - from_buffer..]);
    }

    fn trailing_is_silence(&self, offset: usize, count: usize) -> bool {
        if count < LIVE_VAD_SILENCE {
            return false;
        }
        let tail_start = offset + count - LIVE_VAD_SILENCE;
        let sum_sq: f64 = self
            .samples
            .range(tail_start..offset + count)
            .map(|&s| {
                let v = f64::from(s);
                v * v
            })
            .sum();
        let rms = (sum_sq / LIVE_VAD_SILENCE as f64).sqrt() as f32;
        rms < LIVE_VAD_SILENCE_RMS
    }

    fn window(&self, after: u64, last_preview_end: u64, paused: bool) -> Option<LiveAudioWindow> {
        let oldest = self.end_frame - self.samples.len() as u64;
        let start = after.max(oldest);
        let available = self.end_frame.saturating_sub(start) as usize;
        if available == 0 {
            return None;
        }
        let offset = (start - oldest) as usize;
        let count = available.min(LIVE_WINDOW);

        let should_commit = available >= LIVE_WINDOW
            || (paused && available >= (TARGET_SAMPLE_RATE as usize / 2))
            || (available >= LIVE_VAD_MIN_COMMIT && self.trailing_is_silence(offset, count));

        if should_commit {
            return Some(LiveAudioWindow {
                start_frame: start,
                end_frame: start + count as u64,
                samples: self.samples.range(offset..offset + count).copied().collect(),
                commit: true,
            });
        }

        // Emit an interim preview so speech appears within ~1.2 s instead of waiting for a full 6 s window.
        let preview_end = start + count as u64;
        let new_since_preview = preview_end.saturating_sub(last_preview_end.max(start)) as usize;
        if available >= LIVE_PREVIEW_MIN && new_since_preview >= LIVE_PREVIEW_STEP {
            return Some(LiveAudioWindow {
                start_frame: start,
                end_frame: preview_end,
                samples: self.samples.range(offset..offset + count).copied().collect(),
                commit: false,
            });
        }

        None
    }
}

/// One finished 16 kHz mono PCM16 WAV chunk, positioned on the recorded timeline.
#[derive(Debug, Clone)]
pub struct PcmChunk {
    pub start_ms: i64,
    pub end_ms: i64,
    pub gap_before_ms: i64,
    pub sample_rate: u32,
    pub channels: u16,
    pub wav_bytes: Vec<u8>,
}

/// Persists finished chunks (normally `LocalStore::persist_audio_chunk`). Called on the capture
/// thread; it must not need the recorder lock.
pub type ChunkSink = Arc<dyn Fn(PcmChunk) -> Result<(), String> + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureSource {
    /// OS default input device via cpal.
    DefaultInput,
    /// Audio rendered by one process tree (WASAPI process loopback; Windows only).
    ProcessLoopback { pid: u32 },
    /// No device; feed samples with `push_samples` (tests, headless environments).
    Synthetic,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct CaptureStats {
    pub chunks_persisted: u64,
    pub recorded_ms: i64,
    pub dropped_buffers: u64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AudioLevelReport {
    /// Most recent level, 0.0..=1.0 (dB-scaled RMS, -60 dBFS → 0.0, 0 dBFS → 1.0).
    pub level: f32,
    /// Last `LEVEL_HISTORY` levels, oldest first.
    pub history: Vec<f32>,
    pub capturing: bool,
    pub paused: bool,
    pub device_name: Option<String>,
    pub error: Option<String>,
}

impl Default for AudioLevelReport {
    fn default() -> Self {
        Self {
            level: 0.0,
            history: vec![0.0; LEVEL_HISTORY],
            capturing: false,
            paused: false,
            device_name: None,
            error: None,
        }
    }
}

enum Msg {
    Audio { data: Vec<f32>, sample_rate: u32, channels: u16 },
    Flush(mpsc::Sender<Result<(), String>>),
    Resume,
    Stop(mpsc::Sender<Result<CaptureStats, String>>),
}

struct Shared {
    paused: AtomicBool,
    dropped: AtomicU64,
    levels: Mutex<[f32; LEVEL_HISTORY]>,
    error: Mutex<Option<String>>,
    live: Mutex<LiveAudio>,
}

impl Shared {
    fn new() -> Self {
        Self {
            paused: AtomicBool::new(false),
            dropped: AtomicU64::new(0),
            levels: Mutex::new([0.0; LEVEL_HISTORY]),
            error: Mutex::new(None),
            live: Mutex::new(LiveAudio::default()),
        }
    }

    fn push_level(&self, level: f32) {
        if let Ok(mut l) = self.levels.lock() {
            l.rotate_left(1);
            l[LEVEL_HISTORY - 1] = level.clamp(0.0, 1.0);
        }
    }

    fn set_error(&self, e: String) {
        if let Ok(mut g) = self.error.lock() {
            *g = Some(crate::policy::redact_log_message(&e));
        }
    }
}

/// dB-scaled meter value for an RMS amplitude in 0..=1.
pub fn rms_to_level(rms: f32) -> f32 {
    if rms <= 1e-6 {
        return 0.0;
    }
    ((20.0 * rms.log10() + 60.0) / 60.0).clamp(0.0, 1.0)
}

pub fn rms(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

/// Streaming linear-interpolation resampler (mono f32 → mono f32 at `TARGET_SAMPLE_RATE`).
#[derive(Debug, Clone)]
struct Resampler {
    src_rate: u32,
    step: f64,
    /// Position of the next output sample in input coordinates; -1.0 refers to `prev`.
    pos: f64,
    prev: f32,
}

impl Resampler {
    fn new(src_rate: u32) -> Self {
        let src = src_rate.max(1);
        Self { src_rate: src, step: src as f64 / TARGET_SAMPLE_RATE as f64, pos: 0.0, prev: 0.0 }
    }

    fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        let n = input.len();
        if n == 0 {
            return;
        }
        let last = (n - 1) as f64;
        while self.pos < last {
            let i = self.pos.floor();
            let frac = (self.pos - i) as f32;
            let (a, b) = if i < 0.0 {
                (self.prev, input[0])
            } else {
                let idx = i as usize;
                (input[idx], input[(idx + 1).min(n - 1)])
            };
            out.push(a + (b - a) * frac);
            self.pos += self.step;
        }
        self.pos -= n as f64;
        self.prev = input[n - 1];
    }
}

/// Encode mono/stereo i16 samples as a canonical PCM WAV file.
pub fn encode_wav_pcm16(samples: &[i16], sample_rate: u32, channels: u16) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&channels.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * channels as u32 * 2).to_le_bytes());
    out.extend_from_slice(&(channels * 2).to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for s in samples {
        out.extend_from_slice(&s.to_le_bytes());
    }
    out
}

/// Parsed PCM WAV (`fmt ` + `data` chunks).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PcmWav<'a> {
    pub sample_rate: u32,
    pub channels: u16,
    pub bits_per_sample: u16,
    pub data: &'a [u8],
}

/// Parse a little-endian PCM (format 1) WAV. Returns `None` for anything else.
pub fn parse_pcm_wav(bytes: &[u8]) -> Option<PcmWav<'_>> {
    if bytes.len() < 12 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return None;
    }
    let mut off = 12usize;
    let mut fmt: Option<(u16, u16, u32, u16)> = None;
    while off + 8 <= bytes.len() {
        let id = &bytes[off..off + 4];
        let size = u32::from_le_bytes(bytes[off + 4..off + 8].try_into().ok()?) as usize;
        let body_start = off + 8;
        let body_end = body_start.checked_add(size)?;
        if id == b"fmt " {
            if size < 16 || body_end > bytes.len() {
                return None;
            }
            let b = &bytes[body_start..body_end];
            fmt = Some((
                u16::from_le_bytes([b[0], b[1]]),
                u16::from_le_bytes([b[2], b[3]]),
                u32::from_le_bytes([b[4], b[5], b[6], b[7]]),
                u16::from_le_bytes([b[14], b[15]]),
            ));
        } else if id == b"data" {
            let (format, channels, sample_rate, bits) = fmt?;
            if format != 1 || channels == 0 || sample_rate == 0 {
                return None;
            }
            let end = body_end.min(bytes.len());
            return Some(PcmWav { sample_rate, channels, bits_per_sample: bits, data: &bytes[body_start..end] });
        }
        off = body_end + (size & 1);
    }
    None
}

/// Capture-thread state: resampling, accumulation and chunk emission.
struct Pipeline {
    sink: ChunkSink,
    shared: Arc<Shared>,
    resampler: Option<Resampler>,
    pending: Vec<i16>,
    level_buf: Vec<f32>,
    /// Recorded (pause-excluded) timeline position of `pending[0]`.
    chunk_start_ms: i64,
    /// Total samples emitted to the sink.
    emitted_samples: u64,
    gap_before_ms: i64,
    paused_at: Option<Instant>,
    /// Pipeline-side pause state. Changes only when a Flush/Resume message is processed, so
    /// audio queued BEFORE the pause request is still persisted (message order = time order).
    paused: bool,
    stats: CaptureStats,
}

impl Pipeline {
    fn new(sink: ChunkSink, shared: Arc<Shared>) -> Self {
        Self {
            sink,
            shared,
            resampler: None,
            pending: Vec::with_capacity(CHUNK_SAMPLES),
            level_buf: Vec::with_capacity(LEVEL_WINDOW),
            chunk_start_ms: 0,
            emitted_samples: 0,
            gap_before_ms: 0,
            paused_at: None,
            paused: false,
            stats: CaptureStats::default(),
        }
    }

    fn on_audio(&mut self, data: &[f32], sample_rate: u32, channels: u16) {
        if self.paused {
            return; // discard: breaks are never recorded
        }
        let ch = channels.max(1) as usize;
        let mono: Vec<f32> = data
            .chunks(ch)
            .map(|frame| frame.iter().copied().sum::<f32>() / frame.len() as f32)
            .collect();
        if self.resampler.as_ref().map(|r| r.src_rate) != Some(sample_rate.max(1)) {
            self.resampler = Some(Resampler::new(sample_rate));
        }
        let mut resampled = Vec::with_capacity(mono.len() * TARGET_SAMPLE_RATE as usize / sample_rate.max(1) as usize + 2);
        if let Some(r) = self.resampler.as_mut() {
            r.process(&mono, &mut resampled);
        }
        let mut pcm = Vec::with_capacity(resampled.len());
        for s in resampled {
            let s = if s.is_finite() { s.clamp(-1.0, 1.0) } else { 0.0 };
            self.level_buf.push(s);
            if self.level_buf.len() >= LEVEL_WINDOW {
                self.shared.push_level(rms_to_level(rms(&self.level_buf)));
                self.level_buf.clear();
            }
            pcm.push((s * i16::MAX as f32).round() as i16);
        }
        if let Ok(mut live) = self.shared.live.lock() {
            live.push(&pcm);
        }
        for sample in pcm {
            self.pending.push(sample);
            if self.pending.len() >= CHUNK_SAMPLES {
                if let Err(e) = self.emit() {
                    self.shared.set_error(e);
                }
            }
        }
    }

    /// Hand buffered samples to the sink as one WAV chunk. No-op when nothing is buffered.
    fn emit(&mut self) -> Result<(), String> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let samples = std::mem::take(&mut self.pending);
        let start_ms = self.chunk_start_ms;
        let end_samples = self.emitted_samples + samples.len() as u64;
        let end_ms = (end_samples * 1000 / TARGET_SAMPLE_RATE as u64) as i64;
        let chunk = PcmChunk {
            start_ms,
            end_ms,
            gap_before_ms: self.gap_before_ms,
            sample_rate: TARGET_SAMPLE_RATE,
            channels: 1,
            wav_bytes: encode_wav_pcm16(&samples, TARGET_SAMPLE_RATE, 1),
        };
        self.pending = Vec::with_capacity(CHUNK_SAMPLES);
        // Advance the timeline even if persisting fails so later chunks never overlap.
        self.emitted_samples = end_samples;
        self.chunk_start_ms = end_ms;
        self.gap_before_ms = 0;
        match (self.sink)(chunk) {
            Ok(()) => {
                self.stats.chunks_persisted += 1;
                self.stats.recorded_ms = end_ms;
                Ok(())
            }
            Err(e) => {
                let msg = format!("failed to persist audio chunk {}..{} ms: {}", start_ms, end_ms, e);
                self.stats.last_error = Some(msg.clone());
                Err(msg)
            }
        }
    }

    fn flush_for_pause(&mut self) -> Result<(), String> {
        if !self.paused {
            self.paused_at = Some(Instant::now());
        }
        self.paused = true;
        self.level_buf.clear();
        self.shared.push_level(0.0);
        self.emit()
    }

    fn resume(&mut self) {
        self.paused = false;
        if let Some(t) = self.paused_at.take() {
            self.gap_before_ms += t.elapsed().as_millis() as i64;
        }
        self.resampler = None;
    }
}

fn run_pipeline(rx: Receiver<Msg>, mut pipeline: Pipeline) {
    while let Ok(msg) = rx.recv() {
        match msg {
            Msg::Audio { data, sample_rate, channels } => pipeline.on_audio(&data, sample_rate, channels),
            Msg::Flush(ack) => {
                let _ = ack.send(pipeline.flush_for_pause());
            }
            Msg::Resume => pipeline.resume(),
            Msg::Stop(ack) => {
                let res = pipeline.emit();
                pipeline.stats.dropped_buffers = pipeline.shared.dropped.load(Ordering::SeqCst);
                let out = match res {
                    Ok(()) => Ok(pipeline.stats.clone()),
                    Err(e) => Err(e),
                };
                let _ = ack.send(out);
                return;
            }
        }
    }
    // All senders dropped without Stop: still persist the tail.
    let _ = pipeline.emit();
}

/// A running capture. Dropping it stops the capture and flushes the tail (best effort).
pub struct CaptureHandle {
    tx: SyncSender<Msg>,
    shared: Arc<Shared>,
    stop_device: Option<mpsc::Sender<()>>,
    device_thread: Option<JoinHandle<()>>,
    pipeline_thread: Option<JoinHandle<()>>,
    device_name: Option<String>,
    source: CaptureSource,
    stopped: bool,
}

impl CaptureHandle {
    pub(crate) fn live_window(
        &self,
        after: u64,
        last_preview_end: u64,
        paused: bool,
    ) -> Option<LiveAudioWindow> {
        self.shared.live.lock().ok()?.window(after, last_preview_end, paused)
    }

    pub fn start(source: CaptureSource, sink: ChunkSink) -> Result<Self, String> {
        let shared = Arc::new(Shared::new());
        let (tx, rx) = mpsc::sync_channel::<Msg>(CHANNEL_CAPACITY);
        let pipeline = Pipeline::new(sink, Arc::clone(&shared));
        let pipeline_thread = thread::Builder::new()
            .name("lectra-audio-pipeline".into())
            .spawn(move || run_pipeline(rx, pipeline))
            .map_err(|e| format!("cannot start audio pipeline thread: {}", e))?;

        let mut handle = Self {
            tx,
            shared,
            stop_device: None,
            device_thread: None,
            pipeline_thread: Some(pipeline_thread),
            device_name: None,
            source,
            stopped: false,
        };
        let started = match source {
            CaptureSource::DefaultInput => Some(device::spawn(handle.tx.clone(), Arc::clone(&handle.shared))),
            CaptureSource::ProcessLoopback { pid } => Some(start_process_loopback(pid, handle.tx.clone(), Arc::clone(&handle.shared))),
            CaptureSource::Synthetic => None,
        };
        if let Some(started) = started {
            match started {
                Ok((stop, thread, name)) => {
                    handle.stop_device = Some(stop);
                    handle.device_thread = Some(thread);
                    handle.device_name = Some(name);
                }
                Err(e) => {
                    let _ = handle.stop();
                    return Err(e);
                }
            }
        }
        Ok(handle)
    }

    pub fn source(&self) -> CaptureSource {
        self.source
    }

    pub fn device_name(&self) -> Option<&str> {
        self.device_name.as_deref()
    }

    /// Feed interleaved f32 frames (any rate/channel count). Blocks if the pipeline is behind,
    /// so tests are deterministic; device capture uses a non-blocking path instead.
    pub fn push_samples(&self, interleaved: &[f32], sample_rate: u32, channels: u16) -> Result<(), String> {
        if self.shared.paused.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.tx
            .send(Msg::Audio { data: interleaved.to_vec(), sample_rate, channels })
            .map_err(|_| "audio pipeline stopped".to_string())
    }

    pub fn is_paused(&self) -> bool {
        self.shared.paused.load(Ordering::SeqCst)
    }

    /// Stop accepting samples and persist everything buffered so far.
    pub fn pause(&self) -> Result<(), String> {
        self.shared.paused.store(true, Ordering::SeqCst);
        let (ack_tx, ack_rx) = mpsc::channel();
        self.tx.send(Msg::Flush(ack_tx)).map_err(|_| "audio pipeline stopped".to_string())?;
        ack_rx
            .recv_timeout(Duration::from_secs(30))
            .map_err(|_| "audio pipeline did not acknowledge pause".to_string())?
    }

    pub fn resume(&self) -> Result<(), String> {
        self.tx.send(Msg::Resume).map_err(|_| "audio pipeline stopped".to_string())?;
        self.shared.paused.store(false, Ordering::SeqCst);
        Ok(())
    }

    pub fn level(&self) -> AudioLevelReport {
        let history = self.shared.levels.lock().map(|l| *l).unwrap_or([0.0; LEVEL_HISTORY]);
        AudioLevelReport {
            level: history[LEVEL_HISTORY - 1],
            history: history.to_vec(),
            capturing: !self.stopped,
            paused: self.is_paused(),
            device_name: self.device_name.clone(),
            error: self.shared.error.lock().ok().and_then(|g| g.clone()),
        }
    }

    /// Stop the device, flush the tail chunk and join all threads.
    pub fn stop(&mut self) -> Result<CaptureStats, String> {
        if self.stopped {
            return Ok(CaptureStats::default());
        }
        self.stopped = true;
        // 1. stop the device first so no more audio arrives after the final flush
        if let Some(stop) = self.stop_device.take() {
            let _ = stop.send(());
        }
        if let Some(t) = self.device_thread.take() {
            let _ = t.join();
        }
        // 2. flush + end the pipeline
        let (ack_tx, ack_rx) = mpsc::channel();
        let result = match self.tx.send(Msg::Stop(ack_tx)) {
            Ok(()) => ack_rx
                .recv_timeout(Duration::from_secs(60))
                .unwrap_or_else(|_| Err("audio pipeline did not acknowledge stop".into())),
            Err(_) => Err("audio pipeline already stopped".into()),
        };
        if let Some(t) = self.pipeline_thread.take() {
            let _ = t.join();
        }
        result
    }
}

impl Drop for CaptureHandle {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[cfg(windows)]
fn start_process_loopback(pid: u32, tx: SyncSender<Msg>, shared: Arc<Shared>) -> Result<DeviceStarted, String> {
    process_loopback::spawn(pid, tx, shared)
}

#[cfg(not(windows))]
fn start_process_loopback(_pid: u32, _tx: SyncSender<Msg>, _shared: Arc<Shared>) -> Result<DeviceStarted, String> {
    Err("Zoom 音声の取り込みはこの OS ではまだ対応していません / capturing Zoom audio is not supported on this OS yet".into())
}

/// A running device thread: stop signal, thread handle and a display name.
type DeviceStarted = (mpsc::Sender<()>, JoinHandle<()>, String);

/// Non-blocking hand-off from the realtime audio callback.
fn offer(tx: &SyncSender<Msg>, shared: &Shared, data: Vec<f32>, sample_rate: u32, channels: u16) {
    if shared.paused.load(Ordering::Relaxed) {
        return;
    }
    match tx.try_send(Msg::Audio { data, sample_rate, channels }) {
        Ok(()) => {}
        Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {
            shared.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
}

mod device {
    use super::{offer, Msg, Shared};
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::{SampleFormat, StreamConfig};
    use std::sync::mpsc::{self, SyncSender};
    use std::sync::Arc;
    use std::thread;
    use std::time::Duration;

    type Started = super::DeviceStarted;

    /// Open the default input device on a dedicated thread (cpal streams are not `Send`).
    /// Returns once the stream is playing, or with a clear error.
    pub(super) fn spawn(tx: SyncSender<Msg>, shared: Arc<Shared>) -> Result<Started, String> {
        let (ready_tx, ready_rx) = mpsc::channel::<Result<String, String>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let thread = thread::Builder::new()
            .name("lectra-audio-device".into())
            .spawn(move || {
                let stream = match open_stream(tx, shared) {
                    Ok((stream, name)) => {
                        let _ = ready_tx.send(Ok(name));
                        stream
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                // Park until stop (or the handle is dropped).
                let _ = stop_rx.recv();
                let _ = stream.pause();
                drop(stream);
            })
            .map_err(|e| format!("cannot start audio device thread: {}", e))?;
        match ready_rx.recv_timeout(Duration::from_secs(15)) {
            Ok(Ok(name)) => Ok((stop_tx, thread, name)),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => {
                let _ = stop_tx.send(());
                Err("timed out opening the audio input device (microphone permission prompt pending?)".into())
            }
        }
    }

    fn open_stream(tx: SyncSender<Msg>, shared: Arc<Shared>) -> Result<(cpal::Stream, String), String> {
        let host = cpal::default_host();
        let device = host.default_input_device().ok_or_else(|| {
            "no audio input device is available (connect a microphone, or allow microphone access for Lectra in System Settings > Privacy & Security > Microphone)".to_string()
        })?;
        let name = device.name().unwrap_or_else(|_| "default input".into());
        let supported = device.default_input_config().map_err(|e| {
            format!("audio input device '{}' is not usable (permission denied or busy?): {}", name, e)
        })?;
        let format = supported.sample_format();
        let config: StreamConfig = supported.into();
        let rate = config.sample_rate.0;
        let channels = config.channels;
        let err_shared = Arc::clone(&shared);
        let on_err = move |e: cpal::StreamError| err_shared.set_error(format!("audio input stream error: {}", e));

        let stream = match format {
            SampleFormat::F32 => device.build_input_stream(
                &config,
                move |data: &[f32], _: &cpal::InputCallbackInfo| offer(&tx, &shared, data.to_vec(), rate, channels),
                on_err,
                None,
            ),
            SampleFormat::I16 => device.build_input_stream(
                &config,
                move |data: &[i16], _: &cpal::InputCallbackInfo| {
                    offer(&tx, &shared, data.iter().map(|s| *s as f32 / 32768.0).collect(), rate, channels)
                },
                on_err,
                None,
            ),
            SampleFormat::I32 => device.build_input_stream(
                &config,
                move |data: &[i32], _: &cpal::InputCallbackInfo| {
                    offer(&tx, &shared, data.iter().map(|s| *s as f32 / 2_147_483_648.0).collect(), rate, channels)
                },
                on_err,
                None,
            ),
            SampleFormat::U16 => device.build_input_stream(
                &config,
                move |data: &[u16], _: &cpal::InputCallbackInfo| {
                    offer(&tx, &shared, data.iter().map(|s| (*s as f32 - 32768.0) / 32768.0).collect(), rate, channels)
                },
                on_err,
                None,
            ),
            other => return Err(format!("unsupported input sample format {:?} on '{}'", other, name)),
        }
        .map_err(|e| format!("cannot open audio input '{}' (microphone permission denied?): {}", name, e))?;
        stream
            .play()
            .map_err(|e| format!("cannot start audio input '{}' (microphone permission denied?): {}", name, e))?;
        Ok((stream, name))
    }
}

#[cfg(windows)]
mod process_loopback {
    use super::{offer, DeviceStarted, Msg, Shared};
    use std::collections::VecDeque;
    use std::sync::mpsc::{self, SyncSender, TryRecvError};
    use std::sync::Arc;
    use std::thread;
    use std::time::{Duration, Instant};
    use wasapi::{AudioCaptureClient, AudioClient, Direction, Handle, SampleType, StreamMode, WaveFormat};

    const RATE: u32 = 48_000;
    const CHANNELS: u16 = 2;
    const BYTES_PER_FRAME: usize = 4 * CHANNELS as usize;
    /// Fill silence once delivered audio lags wall-clock time by more than this.
    const MAX_LAG_FRAMES: u64 = RATE as u64 / 5;

    fn open(pid: u32) -> Result<(AudioClient, AudioCaptureClient, Handle), String> {
        let ctx = |what: &str, e: wasapi::WasapiError| format!("Zoom 音声を取り込めません / cannot capture Zoom audio (pid {}): {}: {}", pid, what, e);
        // A fresh thread: COM is not initialised yet, so the result can be ignored safely.
        let _ = wasapi::initialize_mta();
        let format = WaveFormat::new(32, 32, SampleType::Float, RATE as usize, CHANNELS as usize, None);
        let mut client = AudioClient::new_application_loopback_client(pid, true).map_err(|e| ctx("activate", e))?;
        let mode = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 };
        client.initialize_client(&format, Direction::Capture, mode, None).map_err(|e| ctx("initialize", e))?;
        let event = client.set_get_eventhandle().map_err(|e| ctx("event", e))?;
        let capture = client.get_audiocaptureclient().map_err(|e| ctx("capture client", e))?;
        client.start_stream().map_err(|e| ctx("start", e))?;
        Ok((client, capture, event))
    }

    fn drain(capture: &AudioCaptureClient, queue: &mut VecDeque<u8>) -> Result<(), String> {
        while capture.get_next_packet_size().map_err(|e| e.to_string())?.unwrap_or(0) > 0 {
            capture.read_from_device_to_deque(queue).map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub(super) fn spawn(pid: u32, tx: SyncSender<Msg>, shared: Arc<Shared>) -> Result<DeviceStarted, String> {
        let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
        let (stop_tx, stop_rx) = mpsc::channel::<()>();
        let thread = thread::Builder::new()
            .name("lectra-audio-loopback".into())
            .spawn(move || {
                let (client, capture, event) = match open(pid) {
                    Ok(v) => {
                        let _ = ready_tx.send(Ok(()));
                        v
                    }
                    Err(e) => {
                        let _ = ready_tx.send(Err(e));
                        return;
                    }
                };
                let started = Instant::now();
                let mut delivered: u64 = 0;
                let mut queue: VecDeque<u8> = VecDeque::new();
                loop {
                    match stop_rx.try_recv() {
                        Ok(()) | Err(TryRecvError::Disconnected) => break,
                        Err(TryRecvError::Empty) => {}
                    }
                    // A timeout just means Zoom rendered nothing (silence is never an error).
                    let _ = event.wait_for_event(100);
                    if let Err(e) = drain(&capture, &mut queue) {
                        shared.set_error(format!("Zoom audio capture error: {}", e));
                        break;
                    }
                    let frames = queue.len() / BYTES_PER_FRAME;
                    if frames > 0 {
                        let bytes: Vec<u8> = queue.drain(..frames * BYTES_PER_FRAME).collect();
                        let samples: Vec<f32> =
                            bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
                        delivered += frames as u64;
                        offer(&tx, &shared, samples, RATE, CHANNELS);
                    }
                    let expected = (started.elapsed().as_secs_f64() * RATE as f64) as u64;
                    if expected > delivered + MAX_LAG_FRAMES {
                        let missing = expected - delivered;
                        delivered = expected;
                        offer(&tx, &shared, vec![0.0; missing as usize * CHANNELS as usize], RATE, CHANNELS);
                    }
                }
                let _ = client.stop_stream();
            })
            .map_err(|e| format!("cannot start Zoom capture thread: {}", e))?;
        match ready_rx.recv_timeout(Duration::from_secs(15)) {
            Ok(Ok(())) => Ok((stop_tx, thread, format!("Zoom (pid {})", pid))),
            Ok(Err(e)) => {
                let _ = thread.join();
                Err(e)
            }
            Err(_) => {
                let _ = stop_tx.send(());
                Err("timed out starting Zoom audio capture".into())
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_audio_windows_keep_recording_offsets_and_bound_the_backlog() {
        let mut live = LiveAudio::default();
        // Below preview minimum: nothing emitted yet.
        live.push(&vec![500; LIVE_PREVIEW_MIN - 1]);
        assert!(live.window(0, 0, false).is_none());

        // Reaching preview minimum emits a non-committed interim preview.
        live.push(&[500]);
        let preview = live.window(0, 0, false).unwrap();
        assert!(!preview.commit);
        assert_eq!((preview.start_frame, preview.end_frame), (0, LIVE_PREVIEW_MIN as u64));
        // Re-polling immediately without enough new audio does not re-emit.
        assert!(live.window(0, preview.end_frame, false).is_none());

        // Pausing commits whatever is buffered.
        let paused_win = live.window(0, preview.end_frame, true).unwrap();
        assert!(paused_win.commit);
        assert_eq!(paused_win.samples.len(), LIVE_PREVIEW_MIN);

        // Filling up to LIVE_WINDOW emits a committed window.
        let remaining = LIVE_WINDOW - LIVE_PREVIEW_MIN;
        live.push(&vec![500; remaining - 1]);
        live.push(&[400]);
        let window = live.window(0, preview.end_frame, false).unwrap();
        assert!(window.commit);
        assert_eq!((window.start_frame, window.end_frame), (0, LIVE_WINDOW as u64));
        assert_eq!(window.samples[LIVE_WINDOW - 1], 400);
        assert!(live.window(window.end_frame, window.end_frame, false).is_none());

        // Backlog is bounded to LIVE_BUFFER.
        live.push(&vec![500; LIVE_BUFFER + 500]);
        assert_eq!(live.samples.len(), LIVE_BUFFER);
        let window = live.window(0, 0, false).unwrap();
        assert!(window.commit);
        assert_eq!(window.start_frame, (LIVE_WINDOW + 500) as u64);
        assert!(window.samples.iter().all(|&sample| sample == 500));
    }

    #[test]
    fn live_audio_commits_early_on_trailing_silence() {
        let mut live = LiveAudio::default();
        // 1.6 s of speech + 0.5 s of silence = 2.1 s (>= LIVE_VAD_MIN_COMMIT)
        live.push(&vec![2000; TARGET_SAMPLE_RATE as usize * 16 / 10]);
        live.push(&vec![0; TARGET_SAMPLE_RATE as usize * 5 / 10]);
        let win = live.window(0, 0, false).unwrap();
        assert!(win.commit, "trailing silence after >=2 s should commit early");
    }

    fn collecting_sink() -> (ChunkSink, Arc<Mutex<Vec<PcmChunk>>>) {
        let store = Arc::new(Mutex::new(Vec::new()));
        let s2 = Arc::clone(&store);
        let sink: ChunkSink = Arc::new(move |c: PcmChunk| {
            s2.lock().unwrap().push(c);
            Ok(())
        });
        (sink, store)
    }

    fn tone(rate: u32, channels: u16, ms: u32, amp: f32) -> Vec<f32> {
        let frames = (rate as u64 * ms as u64 / 1000) as usize;
        let mut out = Vec::with_capacity(frames * channels as usize);
        for i in 0..frames {
            let v = amp * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / rate as f32).sin();
            for _ in 0..channels {
                out.push(v);
            }
        }
        out
    }

    #[test]
    fn resampler_preserves_duration() {
        for rate in [8_000u32, 16_000, 44_100, 48_000] {
            let mut r = Resampler::new(rate);
            let mut out = Vec::new();
            let input = vec![0.25f32; rate as usize]; // 1 s
            for part in input.chunks(441) {
                r.process(part, &mut out);
            }
            let diff = (out.len() as i64 - TARGET_SAMPLE_RATE as i64).abs();
            assert!(diff <= 2, "rate {} produced {} samples", rate, out.len());
            assert!(out.iter().skip(2).all(|s| (s - 0.25).abs() < 1e-4));
        }
    }

    #[test]
    fn wav_roundtrip_and_parse() {
        let wav = encode_wav_pcm16(&[0, 1000, -1000, i16::MAX], 16_000, 1);
        let p = parse_pcm_wav(&wav).unwrap();
        assert_eq!((p.sample_rate, p.channels, p.bits_per_sample, p.data.len()), (16_000, 1, 16, 8));
        assert!(parse_pcm_wav(b"not a wav").is_none());
    }

    #[test]
    fn synthetic_capture_chunks_every_30s_and_flushes_on_pause_and_stop() {
        let (sink, chunks) = collecting_sink();
        let mut cap = CaptureHandle::start(CaptureSource::Synthetic, sink).unwrap();
        // 65 s of 48 kHz stereo in 1 s buffers -> 2 full chunks emitted during capture
        for _ in 0..65 {
            cap.push_samples(&tone(48_000, 2, 1000, 0.5), 48_000, 2).unwrap();
        }
        cap.pause().unwrap(); // flushes the remaining ~5 s
        // samples while paused are discarded
        cap.push_samples(&tone(48_000, 2, 10_000, 0.5), 48_000, 2).unwrap();
        cap.resume().unwrap();
        cap.push_samples(&tone(16_000, 1, 2_000, 0.5), 16_000, 1).unwrap();
        let stats = cap.stop().unwrap();

        let chunks = chunks.lock().unwrap();
        assert_eq!(chunks.len(), 4, "{:?}", chunks.iter().map(|c| (c.start_ms, c.end_ms)).collect::<Vec<_>>());
        assert_eq!((chunks[0].start_ms, chunks[0].end_ms), (0, 30_000));
        assert_eq!((chunks[1].start_ms, chunks[1].end_ms), (30_000, 60_000));
        assert!((chunks[2].end_ms - 65_000).abs() <= 5);
        assert!((chunks[3].end_ms - chunks[3].start_ms - 2_000).abs() <= 5);
        assert!(chunks[3].gap_before_ms >= 0);
        for w in chunks.windows(2) {
            assert_eq!(w[0].end_ms, w[1].start_ms, "timeline must be contiguous");
        }
        for c in chunks.iter() {
            let p = parse_pcm_wav(&c.wav_bytes).unwrap();
            assert_eq!((p.sample_rate, p.channels, p.bits_per_sample), (16_000, 1, 16));
        }
        assert_eq!(stats.chunks_persisted, 4);
        assert_eq!(stats.recorded_ms, chunks[3].end_ms);
    }

    #[test]
    fn silence_is_not_an_error_and_levels_reflect_input() {
        let (sink, chunks) = collecting_sink();
        let mut cap = CaptureHandle::start(CaptureSource::Synthetic, sink).unwrap();
        cap.push_samples(&vec![0.0; 16_000], 16_000, 1).unwrap();
        cap.pause().unwrap();
        assert!(cap.level().history.iter().all(|&level| level == 0.0));
        cap.resume().unwrap();
        cap.push_samples(&tone(16_000, 1, 500, 0.5), 16_000, 1).unwrap();
        // pipeline is asynchronous: a pause round-trip guarantees the samples were processed
        cap.pause().unwrap();
        let lvl = cap.level();
        assert_eq!(lvl.history.len(), 128);
        // 500 ms at 16 kHz = 8000 samples (resampler emits 7999 -> 6 full 80 ms windows),
        // followed by the zero appended on pause.
        let expected_bars = (500 * TARGET_SAMPLE_RATE as usize / 1000 - 1) / LEVEL_WINDOW;
        let first_bar = LEVEL_HISTORY - 1 - expected_bars;
        assert!(lvl.history[..first_bar].iter().all(|&level| level == 0.0));
        assert!(lvl.history[first_bar..LEVEL_HISTORY - 1].iter().all(|&level| level > 0.5));
        assert_eq!(lvl.level, 0.0); // Pausing appends a zero reading.
        assert!(lvl.paused);
        cap.stop().unwrap();
        assert_eq!(chunks.lock().unwrap().len(), 2);
    }

    #[test]
    fn sink_failure_is_reported_not_panicking() {
        let sink: ChunkSink = Arc::new(|_c| Err("disk full".into()));
        let mut cap = CaptureHandle::start(CaptureSource::Synthetic, sink).unwrap();
        cap.push_samples(&tone(16_000, 1, 1000, 0.1), 16_000, 1).unwrap();
        let err = cap.stop().unwrap_err();
        assert!(err.contains("disk full"));
    }

    /// Real-device check (needs audio output): a child process plays a tone; capturing ITS process
    /// tree records the tone, capturing an unrelated silent process records only silence.
    /// `cargo test process_loopback_records_only_the_target_process -- --ignored --nocapture`
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn process_loopback_records_only_the_target_process() {
        use std::process::{Command, Stdio};
        let dir = tempfile::tempdir().unwrap();
        let wav = dir.path().join("tone.wav");
        let pcm: Vec<i16> = tone(48_000, 1, 6_000, 0.5).iter().map(|s| (s * 32767.0) as i16).collect();
        std::fs::write(&wav, encode_wav_pcm16(&pcm, 48_000, 1)).unwrap();
        let script = format!(
            "Start-Sleep -Milliseconds 500; (New-Object Media.SoundPlayer '{}').PlaySync()",
            wav.display()
        );
        let spawn = |cmd: &str| {
            Command::new("powershell")
                .args(["-NoProfile", "-Command", cmd])
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap()
        };
        let mut player = spawn(&script);
        let mut idle = spawn("Start-Sleep -Seconds 8");

        let (sink_a, chunks_a) = collecting_sink();
        let (sink_b, chunks_b) = collecting_sink();
        let mut target = CaptureHandle::start(CaptureSource::ProcessLoopback { pid: player.id() }, sink_a).unwrap();
        let mut other = CaptureHandle::start(CaptureSource::ProcessLoopback { pid: idle.id() }, sink_b).unwrap();
        thread::sleep(Duration::from_secs(4));
        target.stop().unwrap();
        other.stop().unwrap();
        let _ = player.kill();
        let _ = idle.kill();

        let peak = |chunks: &Arc<Mutex<Vec<PcmChunk>>>| {
            let chunks = chunks.lock().unwrap();
            let mut samples = Vec::new();
            for c in chunks.iter() {
                let p = parse_pcm_wav(&c.wav_bytes).unwrap();
                samples.extend(p.data.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0));
            }
            let dur_ms = chunks.last().map(|c| c.end_ms).unwrap_or(0);
            (samples.iter().fold(0f32, |m, s| m.max(s.abs())), dur_ms)
        };
        let (peak_target, dur_target) = peak(&chunks_a);
        let (peak_other, dur_other) = peak(&chunks_b);
        eprintln!("target peak={peak_target:.3} dur={dur_target}ms; other peak={peak_other:.3} dur={dur_other}ms");
        assert!(peak_target > 0.2, "tone from the target process was not captured");
        assert!(peak_other < 0.01, "audio from another process leaked into the capture");
        // silence is filled, so both timelines follow wall-clock time (~4 s)
        assert!((3_500..=4_600).contains(&dur_target), "{dur_target}");
        assert!((3_500..=4_600).contains(&dur_other), "{dur_other}");
    }
}
