//! Windows 11 WASAPI Process Loopback capture scaffold (SPEC-01 §2, §3.3).
//! Uses AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK targeting only the permitted Zoom PID.
//!
//! NOTE: reference sketch only — it is NOT compiled into the app. The shipping implementation is in
//! `desktop/src-tauri/src/audio_capture.rs`.

#[derive(Debug, Clone)]
pub struct WasapiLoopbackConfig {
    pub target_pid: u32,
    pub sample_rate: u32,
    pub channels: u16,
    pub chunk_duration_secs: u32,
}

impl Default for WasapiLoopbackConfig {
    fn default() -> Self {
        Self {
            target_pid: 0,
            sample_rate: 16_000,
            channels: 1,
            chunk_duration_secs: 30,
        }
    }
}

/// P0 Windows activation contract:
/// 1. Populate AUDIOCLIENT_ACTIVATION_PARAMS with AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK.
/// 2. Set ProcessLoopbackParams.TargetProcessId = config.target_pid and
///    ProcessLoopbackMode = PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE.
/// 3. Call ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, ...).
/// 4. Stream PCM into 30s FLAC/WAV chunks and keep microphone track isolated (default OFF).
pub fn describe_activation_contract(config: &WasapiLoopbackConfig) -> String {
    format!(
        "WASAPI Process Loopback pid={} rate={}Hz ch={} chunk={}s",
        config.target_pid, config.sample_rate, config.channels, config.chunk_duration_secs
    )
}
