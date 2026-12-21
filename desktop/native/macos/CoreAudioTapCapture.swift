import Foundation
import CoreAudio

/// macOS 14.2+ Core Audio Process Tap scaffold (SPEC-01 §2, §3.3).
/// Captures only explicitly permitted Zoom Workplace process audio; never bypasses OS permission.
///
/// NOTE: reference sketch only — it is NOT compiled into the app. The shipping implementation is
/// `desktop/src-tauri/src/macos_bridge.m` (built by `build.rs`, driven from
/// `audio_capture.rs::macos_process_loopback`), which adds the private tap-only aggregate device,
/// IOProc format conversion, Zoom helper-process tracking and teardown.
@available(macOS 14.2, *)
public final class CoreAudioTapCapture {
    public struct Config {
        public let targetBundleId: String
        public let sampleRate: Double
        public let channels: UInt32
        public let chunkDurationSeconds: Double

        public init(
            targetBundleId: String = "us.zoom.xos",
            sampleRate: Double = 16_000,
            channels: UInt32 = 1,
            chunkDurationSeconds: Double = 30.0
        ) {
            self.targetBundleId = targetBundleId
            self.sampleRate = sampleRate
            self.channels = channels
            self.chunkDurationSeconds = chunkDurationSeconds
        }
    }

    public enum CaptureError: Error {
        case targetProcessNotFound(String)
        case tapCreationFailed(OSStatus)
        case aggregateDeviceCreationFailed(OSStatus)
    }

    private let config: Config
    private var tapID: AudioObjectID = AudioObjectID(kAudioObjectUnknown)

    public init(config: Config = Config()) {
        self.config = config
    }

    /// Build a stereo/mono tap description targeting only the specified Zoom process object IDs.
    public func createProcessTap(processObjectIDs: [AudioObjectID]) throws -> AudioObjectID {
        guard !processObjectIDs.isEmpty else {
            throw CaptureError.targetProcessNotFound(config.targetBundleId)
        }
        let tapDesc = CATapDescription(stereoMixdownOfProcesses: processObjectIDs)
        tapDesc.name = "Lectra Zoom Audio Tap"
        tapDesc.isPrivate = true
        tapDesc.muteBehavior = .unmuted

        var createdTapID = AudioObjectID(kAudioObjectUnknown)
        let status = AudioHardwareCreateProcessTap(tapDesc, &createdTapID)
        guard status == noErr else {
            throw CaptureError.tapCreationFailed(status)
        }
        self.tapID = createdTapID
        return createdTapID
    }

    public func stop() {
        if tapID != AudioObjectID(kAudioObjectUnknown) {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = AudioObjectID(kAudioObjectUnknown)
        }
    }
}
